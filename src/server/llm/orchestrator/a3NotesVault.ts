/**
 * A3 — Notes Vault: draft, confirm and apply changes to a user's notes.
 */

import { TRPCError } from "@trpc/server";
import { and, eq, inArray, isNull } from "drizzle-orm";

import { buildBeforeImage } from "~/server/llm/beforeImage";

import type { TRPCContext } from "~/server/api/trpc";

import {
  NotesVaultDraftSchema,
  type NotesVaultDraft,
  type NotesVaultApplyOutput,
} from "~/server/llm/schemas/a3NotesVaultSchemas";

import {
  buildA3Context,
  type NotesVaultContextPack,
} from "~/server/llm/context/a3ContextBuilder";

import {
  A3_NOTE_FULL_MAX_CHARS,
  getA3SystemPrompt,
  noteVisibility,
} from "~/server/llm/prompts/a3Prompts";

import { completeJson } from "~/server/llm/core/jsonRepair";
import { chatCompletion } from "~/server/llm/core/modelClient";
import { toPlainText } from "~/server/llm/core/plainText";

import { handoffContextMessages } from "~/server/llm/prompts/handoffContext";
import { replyLanguageMessages } from "~/server/llm/prompts/replyLanguage";
import { fixedReplyLanguage } from "~/server/llm/prompts/languageRules";

import {
  stickyNotes,
  agentNotesVaultDrafts,
  agentNotesVaultApplies,
} from "~/server/db/schema";
import {
  createDraftId,
  requireUserId,
  computePlanHash,
  mintConfirmationToken,
  readConfirmationToken,
  tokenStillUsable,
  withDraftClaim,
} from "./shared";
import { noteContentHash, noteContentHashIs } from "./noteVersion";

/** Re-exported: the draft records it for every update, and tests compare it. */
export { noteContentHash };

type UpdateRefusal = "missing" | "locked" | "tooLong" | "notRead";

const UPDATE_REFUSALS: Record<UpdateRefusal, { en: string; bg: string }> = {
  missing: {
    en: "That note is not one of your notes, so it was left as it is.",
    bg: "Тази бележка не е сред вашите, затова не е променена.",
  },
  locked: {
    en: "This note is locked. Unlock it in Notes and edit it there.",
    bg: "Бележката е заключена. Отключете я в „Бележки“ и я редактирайте там.",
  },
  tooLong: {
    en: "This note is too long to rewrite safely from the chat. Edit it in Notes.",
    bg: "Бележката е твърде дълга, за да се пренапише безопасно от чата. Редактирайте я в „Бележки“.",
  },
  notRead: {
    en: "I could not read all of this note in this request. Open the note and ask again from there.",
    bg: "Не успях да прочета цялата бележка в тази заявка. Отворете бележката и попитайте отново оттам.",
  },
};

/**
 * Keep only the updates the model could make safely, and stamp each with the
 * hash of the text it was drafted from.
 *
 * An update replaces a note's whole text. The model used to be shown note ids
 * and nothing else, told to "preserve the rest of the note content", and its
 * `nextContent` was written over whatever the note held — so "add a line to my
 * list" saved the line and lost the list. Now the prompt carries the text, and
 * this is the server's half: an update survives only for one of the user's own
 * notes whose complete text was in the prompt (`noteVisibility` decides both).
 * The rest move to `blocked` with a reason in the user's language.
 *
 * Pure, so the rule is testable without a model or a database.
 */
export function guardNoteUpdates(
  plan: NotesVaultDraft,
  context: Pick<NotesVaultContextPack, "notes" | "focusNoteIds" | "locale">,
): NotesVaultDraft {
  const shown = new Map(noteVisibility(context).map((v) => [v.note.id, v]));
  const lang = context.locale === "bg" ? "bg" : "en";

  const blocked = [...plan.blocked];
  const operations: NotesVaultDraft["operations"] = [];

  for (const op of plan.operations) {
    if (op.type !== "update") {
      operations.push(op);
      continue;
    }

    const entry = shown.get(op.noteId);
    let refusal: UpdateRefusal | null = null;
    if (!entry) refusal = "missing";
    else if (entry.visibility === "locked") refusal = "locked";
    else if (entry.visibility !== "complete" || entry.note.unlockedContent === undefined) {
      refusal =
        (entry.note.unlockedContent ?? "").length > A3_NOTE_FULL_MAX_CHARS ? "tooLong" : "notRead";
    }

    if (refusal || !entry) {
      blocked.push({ noteId: op.noteId, reason: UPDATE_REFUSALS[refusal ?? "missing"][lang] });
      continue;
    }

    operations.push({
      ...op,
      requiresUnlocked: false,
      baseContentHash: noteContentHash(entry.note.unlockedContent ?? ""),
    });
  }

  return { ...plan, operations, blocked };
}

export const a3NotesVault = {
  async notesVaultDraft(input: {
    ctx: TRPCContext;
    message: string;
    handoffContext?: Record<string, unknown>;
    /**
     * The user's own words this turn, when `message` is another agent's
     * paraphrase of them. Used to pin the reply language, nothing else.
     */
    originalMessage?: string;
  }): Promise<{ draftId: string; plan: NotesVaultDraft }> {
    const userId = requireUserId(input.ctx);
    const draftId = createDraftId();

    const contextPack = await buildA3Context({
      ctx: input.ctx,
      handoffContext: input.handoffContext,
    });

    const systemPrompt = getA3SystemPrompt(
      contextPack,
      input.originalMessage,
      input.message,
    );

    const parseResult = await completeJson({
      messages: [
        { role: "system", content: systemPrompt },
        ...replyLanguageMessages({
          locale: contextPack.locale,
          fixed: fixedReplyLanguage(contextPack.agentSettings),
          message: input.message,
          originalMessage: input.originalMessage,
        }),
        ...handoffContextMessages(input.handoffContext),
        { role: "user", content: input.message },
      ],
      schema: NotesVaultDraftSchema,
      temperature: 0.2,
      purpose: "a3.draft",
      userId,
    });

    if (!parseResult.success) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Invalid A3 plan JSON: ${parseResult.error}`,
      });
    }

    // Updates only where the model read the whole note, each tied to that text.
    const guardedPlan = guardNoteUpdates(parseResult.data, contextPack);

    // Resolve generateAndCreate operations with a second model call each.
    const resolvedOps: typeof guardedPlan.operations = [];
    for (const op of guardedPlan.operations) {
      if (op.type !== "generateAndCreate") {
        resolvedOps.push(op);
        continue;
      }
      try {
        const gen = await chatCompletion({
          temperature: 0.5,
          maxTokens: 4000,
          purpose: "a3.generate",
          messages: [
            {
              role: "system",
              content: `You are a note-writing assistant. Write the requested note content in plain text (markdown allowed). Write only the content — no preamble, no "Here is the note:", no meta-commentary. Be thorough and useful.`,
            },
            { role: "user", content: op.prompt },
          ],
        });
        const content = toPlainText(gen.content);
        resolvedOps.push({
          type: "create" as const,
          content: content.length > 0 ? content : `[Generated content for: ${op.prompt}]`,
          reason: op.reason,
        });
      } catch {
        // If generation fails, keep a placeholder so the plan is not empty.
        resolvedOps.push({
          type: "create" as const,
          content: `[Content generation failed for: ${op.prompt}]`,
          reason: op.reason,
        });
      }
    }

    const resolvedPlan = { ...guardedPlan, operations: resolvedOps };
    const planHash = computePlanHash(resolvedPlan);
    const plan: NotesVaultDraft = { ...resolvedPlan, planHash };

    await input.ctx.db.insert(agentNotesVaultDrafts).values({
      id: draftId,
      userId,
      message: input.message,
      planJson: JSON.stringify(plan),
      planHash,
      status: "draft",
    });

    return { draftId, plan };
  },

  async notesVaultConfirm(input: {
    ctx: TRPCContext;
    draftId: string;
    edits?: Array<{ index: number; content: string }>;
  }): Promise<{
    confirmationToken: string;
    summary: {
      creates: number;
      updates: number;
      deletes: number;
      blocked: number;
    };
  }> {
    const userId = requireUserId(input.ctx);

    const [draft] = await input.ctx.db
      .select({
        id: agentNotesVaultDrafts.id,
        userId: agentNotesVaultDrafts.userId,
        planJson: agentNotesVaultDrafts.planJson,
        planHash: agentNotesVaultDrafts.planHash,
        status: agentNotesVaultDrafts.status,
        confirmationToken: agentNotesVaultDrafts.confirmationToken,
      })
      .from(agentNotesVaultDrafts)
      .where(eq(agentNotesVaultDrafts.id, input.draftId))
      .limit(1);

    if (!draft)
      throw new TRPCError({ code: "NOT_FOUND", message: "Draft not found" });
    if (draft.userId !== userId) throw new TRPCError({ code: "FORBIDDEN" });
    if (draft.status === "confirmed") {
      // Idempotent confirm: allow the UI to recover if the user clicks Confirm twice.
      // Hand back the stored token while it can still be applied with; once it
      // has run out, mint and store a fresh one so the plan can still be applied.
      let confirmationToken = draft.confirmationToken;
      if (!tokenStillUsable(confirmationToken)) {
        confirmationToken = mintConfirmationToken({
          userId,
          draftId: draft.id,
          planHash: draft.planHash,
          expiresAt: Date.now() + 10 * 60 * 1000,
        });
        await input.ctx.db
          .update(agentNotesVaultDrafts)
          .set({ confirmationToken, updatedAt: new Date() })
          .where(
            and(
              eq(agentNotesVaultDrafts.id, draft.id),
              eq(agentNotesVaultDrafts.status, "confirmed"),
            ),
          );
      }
      return {
        confirmationToken,
        summary: {
          creates: 0,
          updates: 0,
          deletes: 0,
          blocked: 0,
        },
      };
    }

    if (draft.status !== "draft") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Draft is not confirmable (status=${draft.status})`,
      });
    }

    let plan = NotesVaultDraftSchema.parse(
      JSON.parse(draft.planJson) as unknown,
    );

    // The hash the confirmation token is minted against. It must match whatever
    // ends up in the `planHash` column, or apply rejects every edited plan.
    let effectivePlanHash = draft.planHash;

    // Apply user edits if provided
    if (input.edits && input.edits.length > 0) {
      const updatedOperations = [...plan.operations];
      for (const edit of input.edits) {
        if (edit.index >= 0 && edit.index < updatedOperations.length) {
          const op = updatedOperations[edit.index];
          if (op?.type === "create") {
            updatedOperations[edit.index] = { ...op, content: edit.content };
          } else if (op?.type === "update") {
            updatedOperations[edit.index] = {
              ...op,
              nextContent: edit.content,
            };
          }
          // Don't allow editing delete operations
        }
      }

      // Re-hash exactly the way the draft did: `computePlanHash` over the plan
      // *without* its own `planHash` field, then embed the result. A local
      // `crypto.createHash(JSON.stringify(...)).slice(0, 16)` here produced a
      // value the apply path could never reproduce, and — because the token was
      // still minted from the stale `draft.planHash` below — every edited plan
      // failed apply with "Plan hash mismatch".
      const { planHash: _previous, ...edited } = {
        ...plan,
        operations: updatedOperations,
      };
      effectivePlanHash = computePlanHash(edited);
      plan = { ...edited, planHash: effectivePlanHash };

      // Update the stored draft with edited plan
      await input.ctx.db
        .update(agentNotesVaultDrafts)
        .set({
          planJson: JSON.stringify(plan),
          planHash: effectivePlanHash,
          updatedAt: new Date(),
        })
        .where(eq(agentNotesVaultDrafts.id, draft.id));
    }

    const confirmationToken =
      // A token minted before an edit is bound to the pre-edit hash, so it is
      // only reusable when the plan did not change.
      (input.edits?.length ? null : draft.confirmationToken) ??
      mintConfirmationToken({
        userId,
        draftId: draft.id,
        planHash: effectivePlanHash,
        expiresAt: Date.now() + 10 * 60 * 1000,
      });

    await input.ctx.db
      .update(agentNotesVaultDrafts)
      .set({
        status: "confirmed",
        confirmationToken,
        confirmedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(agentNotesVaultDrafts.id, draft.id));

    const creates = plan.operations.filter((o) => o.type === "create").length;
    const updates = plan.operations.filter((o) => o.type === "update").length;
    const deletes = plan.operations.filter((o) => o.type === "delete").length;

    return {
      confirmationToken,
      summary: {
        creates,
        updates,
        deletes,
        blocked: plan.blocked.length,
      },
    };
  },

  notesVaultApply: withDraftClaim(async (input: {
    ctx: TRPCContext;
    draftId: string;
    confirmationToken: string;
  }, claim): Promise<NotesVaultApplyOutput> => {
    const userId = requireUserId(input.ctx);

    const payload = readConfirmationToken(input.confirmationToken);
    if (payload.userId !== userId || payload.draftId !== input.draftId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Confirmation token does not match user/draft",
      });
    }
    if (Date.now() > payload.expiresAt) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Confirmation token expired",
      });
    }

    const [draft] = await input.ctx.db
      .select({
        id: agentNotesVaultDrafts.id,
        userId: agentNotesVaultDrafts.userId,
        planJson: agentNotesVaultDrafts.planJson,
        planHash: agentNotesVaultDrafts.planHash,
        status: agentNotesVaultDrafts.status,
        confirmationToken: agentNotesVaultDrafts.confirmationToken,
      })
      .from(agentNotesVaultDrafts)
      .where(eq(agentNotesVaultDrafts.id, input.draftId))
      .limit(1);

    if (!draft)
      throw new TRPCError({ code: "NOT_FOUND", message: "Draft not found" });
    if (draft.userId !== userId) throw new TRPCError({ code: "FORBIDDEN" });
    if (draft.status !== "confirmed") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Draft is not applicable (status=${draft.status})`,
      });
    }
    if (draft.planHash !== payload.planHash) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Plan hash mismatch",
      });
    }
    if (draft.confirmationToken !== input.confirmationToken) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Confirmation token mismatch",
      });
    }

    // The checks above read the draft; this takes it, in one statement, so a
    // second apply with the same token — another tab, a retry — finds it gone.
    await claim.take(input.ctx, agentNotesVaultDrafts, {
      id: draft.id,
      userId,
      confirmationToken: input.confirmationToken,
    });

    const plan = NotesVaultDraftSchema.parse(
      JSON.parse(draft.planJson) as unknown,
    );

    const createdNoteIds: number[] = [];
    const updatedNoteIds: number[] = [];
    /**
     * The hash of the text each create or update wrote. Undo removes a created
     * note, or writes an edited one's old text back, only while the note still
     * holds exactly this — so it never reverts on top of a later edit.
     */
    const noteVersions: Record<number, string> = {};
    const deletedNoteIds: number[] = [];
    const blockedNoteIds: number[] = [];

    // The notes this plan may change, as they are now — captured before the loop
    // touches any of them, so an edit can be rolled back. See `beforeImage.ts`.
    //
    // Read fresh, password hash included: whether a note is locked is decided
    // here, at apply, not by the draft and not by anything the client sends. A
    // locked note is never changed by this agent, so it never enters the image
    // either — there is nothing to roll back, and its ciphertext stays put.
    const touchedNoteIds = [
      ...new Set(
        plan.operations
          .filter((op) => op.type === "update" || op.type === "delete")
          .map((op) => (op as { noteId: number }).noteId),
      ),
    ];

    const touchedRows = touchedNoteIds.length
      ? await input.ctx.db
          .select({
            id: stickyNotes.id,
            title: stickyNotes.title,
            content: stickyNotes.content,
            passwordHash: stickyNotes.passwordHash,
          })
          .from(stickyNotes)
          .where(
            and(
              inArray(stickyNotes.id, touchedNoteIds),
              eq(stickyNotes.createdById, userId),
            ),
          )
      : [];

    const beforeImage = buildBeforeImage({
      notes: touchedRows
        .filter((n) => !n.passwordHash)
        .map(({ id, title, content }) => ({ id, title, content })),
    });
    const beforeById = new Map(touchedRows.map((n) => [n.id, n]));

    for (const op of plan.operations) {
      if (op.type === "create") {
        const inserted = await input.ctx.db
          .insert(stickyNotes)
          .values({
            content: op.content,
            createdById: userId,
            shareStatus: "private",
          })
          .returning({ id: stickyNotes.id });
        if (inserted[0]?.id) {
          createdNoteIds.push(inserted[0].id);
          noteVersions[inserted[0].id] = noteContentHash(op.content);
        }
        continue;
      }

      if (op.type === "update") {
        // Written only over the exact text the draft was made from. A plan
        // without the hash predates that rule — drafted blind — and a note that
        // changed since the draft would lose the newer edit, so both are blocked.
        //
        // And never into a locked note, whatever the draft says, read fresh
        // here and again in the UPDATE. Its content column holds ciphertext:
        // writing plaintext there removed the encryption and bricked the note,
        // since every read path then decrypts it (the bug `note.update` refuses
        // for the same reason). The agent has no password to encrypt with, so
        // a locked note is edited in Notes, not here.
        const current = beforeById.get(op.noteId);
        if (
          !op.baseContentHash ||
          !current ||
          current.passwordHash ||
          noteContentHash(current.content) !== op.baseContentHash
        ) {
          blockedNoteIds.push(op.noteId);
          continue;
        }

        const updated = await input.ctx.db
          .update(stickyNotes)
          .set({ content: op.nextContent, updatedAt: new Date() })
          .where(
            and(
              eq(stickyNotes.id, op.noteId),
              eq(stickyNotes.createdById, userId),
              isNull(stickyNotes.passwordHash),
              noteContentHashIs(op.baseContentHash),
            ),
          )
          .returning({ id: stickyNotes.id });
        if (updated.length === 0) {
          blockedNoteIds.push(op.noteId);
          continue;
        }
        updatedNoteIds.push(op.noteId);
        noteVersions[op.noteId] = noteContentHash(op.nextContent);
        continue;
      }

      if (op.type === "delete") {
        if (!op.dangerous) {
          blockedNoteIds.push(op.noteId);
          continue;
        }

        // A locked note is deleted in Notes, behind its password — never on a
        // claim. This used to pass when the client sent any text for the note
        // under `handoffContext.unlockedNotes`, password or not.
        const current = beforeById.get(op.noteId);
        if (!current || current.passwordHash) {
          blockedNoteIds.push(op.noteId);
          continue;
        }

        const removed = await input.ctx.db
          .delete(stickyNotes)
          .where(
            and(
              eq(stickyNotes.id, op.noteId),
              eq(stickyNotes.createdById, userId),
              isNull(stickyNotes.passwordHash),
            ),
          )
          .returning({ id: stickyNotes.id });
        if (removed.length === 0) {
          blockedNoteIds.push(op.noteId);
          continue;
        }
        deletedNoteIds.push(op.noteId);
      }
    }

    await input.ctx.db.insert(agentNotesVaultApplies).values({
      draftId: draft.id,
      userId,
      planHash: draft.planHash,
      resultJson: JSON.stringify({
        createdNoteIds,
        updatedNoteIds,
        deletedNoteIds,
        blockedNoteIds,
        versions: noteVersions,
      }),
      beforeJson: JSON.stringify(beforeImage),
    });

    await input.ctx.db
      .update(agentNotesVaultDrafts)
      .set({ status: "applied", appliedAt: new Date(), updatedAt: new Date() })
      .where(eq(agentNotesVaultDrafts.id, draft.id));

    return {
      applied: true as const,
      results: {
        createdNoteIds,
        updatedNoteIds,
        deletedNoteIds,
        blockedNoteIds,
      },
    };
  }, { transaction: true }),

  // ---------------------------------------------------------------------------
  // A2 Task Planner API
  // ---------------------------------------------------------------------------
};
