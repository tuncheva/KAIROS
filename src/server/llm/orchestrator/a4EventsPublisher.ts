/**
 * A4 — Events Publisher: draft, confirm and apply event changes.
 */

import { TRPCError } from "@trpc/server";
import { eq, and, inArray } from "drizzle-orm";

import type { TRPCContext } from "~/server/api/trpc";

import {
  EventsPublisherDraftSchema,
  type EventsPublisherDraft,
  type EventsPublisherApplyOutput,
} from "~/server/llm/schemas/a4EventsPublisherSchemas";

import {
  buildA4Context,
  type A4ContextPack,
} from "~/server/llm/context/a4ContextBuilder";

import { getA4SystemPrompt } from "~/server/llm/prompts/a4Prompts";
import { completeJson } from "~/server/llm/core/jsonRepair";

import { handoffContextMessages } from "~/server/llm/prompts/handoffContext";
import { replyLanguageMessages } from "~/server/llm/prompts/replyLanguage";
import { fixedReplyLanguage } from "~/server/llm/prompts/languageRules";
import { applyEventDefaults } from "~/server/llm/agents/defaults";

import {
  events as eventsTable,
  eventComments,
  eventLikes,
  eventRsvps,
  agentEventsPublisherDrafts,
  agentEventsPublisherApplies,
} from "~/server/db/schema";
import {
  createDraftId,
  requireUserId,
  computePlanHash,
  mintConfirmationToken,
  readConfirmationToken,
} from "./shared";
import { getCalendarAccess } from "~/server/llm/calendar/calendarToken";
import { eventSubscribers } from "~/server/notifications/audience";
import {
  notifyEventCancelled,
  notifyEventChanged,
  notifyEventComment,
  notifyEventLike,
  notifyEventRsvp,
} from "~/server/notifications/eventNotices";
import {
  createGoogleCalendarEvent,
  deleteGoogleCalendarEvent,
  hasWriteScope,
} from "~/server/calendar/google";
import { applyOnce } from "~/server/llm/planGateway";
import {
  buildBeforeImage,
  snapshotRow,
  type RowSnapshot,
} from "~/server/llm/beforeImage";

/** The event fields an A4 update can change, and so the ones undo may write back. */
export const EVENT_UNDO_FIELDS = [
  "title",
  "description",
  "eventDate",
  "region",
  "enableRsvp",
  "sendReminders",
] as const;

/** The event row with exactly those fields, for the image and for undo. */
export const eventUndoColumns = {
  id: eventsTable.id,
  title: eventsTable.title,
  description: eventsTable.description,
  eventDate: eventsTable.eventDate,
  region: eventsTable.region,
  enableRsvp: eventsTable.enableRsvp,
  sendReminders: eventsTable.sendReminders,
};

/**
 * Load a draft and assert it belongs to the caller.
 *
 * Drafts used to live in a module-level `Map`, so they vanished on restart and
 * were invisible to every other instance. They are rows now, like A2's and A3's.
 */
async function loadDraft(ctx: TRPCContext, draftId: string, userId: string) {
  const [draft] = await ctx.db
    .select({
      id: agentEventsPublisherDrafts.id,
      userId: agentEventsPublisherDrafts.userId,
      planJson: agentEventsPublisherDrafts.planJson,
      planHash: agentEventsPublisherDrafts.planHash,
      status: agentEventsPublisherDrafts.status,
      confirmationToken: agentEventsPublisherDrafts.confirmationToken,
    })
    .from(agentEventsPublisherDrafts)
    .where(eq(agentEventsPublisherDrafts.id, draftId))
    .limit(1);

  if (!draft)
    throw new TRPCError({ code: "NOT_FOUND", message: "Draft not found" });
  if (draft.userId !== userId) throw new TRPCError({ code: "FORBIDDEN" });
  return draft;
}

/** Hash a plan the same way `notesVaultDraft` does: over the plan minus its own hash. */
function hashPlan(plan: EventsPublisherDraft): string {
  const { planHash: _embedded, ...rest } = plan;
  return computePlanHash(rest);
}

/**
 * The messages A4 drafts from, in order: system prompt, reply language, the
 * concierge's handoff details, the request.
 *
 * Split from the draft function so the evaluation sends exactly these messages
 * over a context pack built from the sample workspace, instead of a copy that
 * could drift from what the product sends.
 */
export function a4DraftMessages(
  contextPack: A4ContextPack,
  input: {
    message: string;
    originalMessage?: string;
    handoffContext?: Record<string, unknown>;
  },
) {
  return [
    {
      role: "system" as const,
      content: getA4SystemPrompt(
        contextPack,
        input.originalMessage,
        input.message,
      ),
    },
    ...replyLanguageMessages({
      locale: contextPack.locale,
      fixed: fixedReplyLanguage(contextPack.agentSettings),
      message: input.message,
      originalMessage: input.originalMessage,
    }),
    ...handoffContextMessages(input.handoffContext),
    { role: "user" as const, content: input.message },
  ];
}

/**
 * The apply itself, run by `applyOnce` inside a transaction that holds the
 * draft row locked, with `input.ctx.db` bound to that transaction.
 */
async function applyEventsPlanLocked(input: {
  ctx: TRPCContext;
  draftId: string;
  confirmationToken: string;
}): Promise<EventsPublisherApplyOutput> {
  const userId = requireUserId(input.ctx);
  const tokenPayload = readConfirmationToken(input.confirmationToken);

  if (tokenPayload.userId !== userId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Token user mismatch",
    });
  }
  if (tokenPayload.draftId !== input.draftId) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Token/draft mismatch",
    });
  }
  if (Date.now() > tokenPayload.expiresAt) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Confirmation token expired",
    });
  }

  const draft = await loadDraft(input.ctx, input.draftId, userId);
  if (draft.status !== "confirmed") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Draft is not applicable (status=${draft.status})`,
    });
  }
  if (draft.planHash !== tokenPayload.planHash) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Plan was modified after confirmation",
    });
  }
  if (draft.confirmationToken !== input.confirmationToken) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Confirmation token mismatch",
    });
  }

  const plan = EventsPublisherDraftSchema.parse(
    JSON.parse(draft.planJson) as unknown,
  );
  if (hashPlan(plan) !== draft.planHash) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Plan was modified after confirmation",
    });
  }

  const results: EventsPublisherApplyOutput["results"] = {
    createdEventIds: [],
    updatedEventIds: [],
    deletedEventIds: [],
    commentsAdded: 0,
    commentsRemoved: 0,
    rsvpsSet: 0,
    likesToggled: 0,
    calendarCreated: 0,
    calendarDeleted: 0,
    calendarRefused: [],
  };

  const db = input.ctx.db;

  // Creates
  for (const create of plan.creates) {
    const [inserted] = await db
      .insert(eventsTable)
      .values({
        title: create.title,
        description: create.description,
        eventDate: new Date(create.eventDate),
        endsAt: create.endsAt ? new Date(create.endsAt) : null,
        region: create.region,
        enableRsvp: create.enableRsvp ?? false,
        sendReminders: create.sendReminders ?? false,
        imageUrl: create.imageUrl ?? null,
        createdById: userId,
      })
      .returning({ id: eventsTable.id });
    if (inserted) results.createdEventIds.push(inserted.id);
  }

  // Updates
  //
  // Every mutation below is scoped by `createdById` as well as by id. Draft
  // time filtered these against the 30-event context pack, but that is a
  // relevance filter, not an authorization boundary: it runs before the plan
  // round-trips through storage, and it only ever saw a slice of the table.
  // A2 re-checks permissions at apply time for the same reason.
  //
  // The agent acts for the user, so its edits tell subscribers exactly what
  // the same edit made by hand in the router would — and nothing more.
  /** Each updated event as it was before this apply, for undo. */
  const eventsBefore = new Map<number, RowSnapshot>();
  for (const update of plan.updates) {
    const [before] = await db
      .select({
        title: eventsTable.title,
        eventDate: eventsTable.eventDate,
        region: eventsTable.region,
      })
      .from(eventsTable)
      .where(
        and(
          eq(eventsTable.id, update.eventId),
          eq(eventsTable.createdById, userId),
        ),
      )
      .limit(1);

    // The event as it was, for undo, before anything below writes to it.
    if (before && !eventsBefore.has(update.eventId)) {
      const [full] = await db
        .select(eventUndoColumns)
        .from(eventsTable)
        .where(eq(eventsTable.id, update.eventId))
        .limit(1);
      if (full) eventsBefore.set(update.eventId, snapshotRow(full, EVENT_UNDO_FIELDS));
    }

    const patched = await db
      .update(eventsTable)
      .set({
        ...(update.patch.title !== undefined && {
          title: update.patch.title,
        }),
        ...(update.patch.description !== undefined && {
          description: update.patch.description,
        }),
        ...(update.patch.eventDate !== undefined && {
          eventDate: new Date(update.patch.eventDate),
        }),
        ...(update.patch.region !== undefined && {
          region: update.patch.region,
        }),
        ...(update.patch.enableRsvp !== undefined && {
          enableRsvp: update.patch.enableRsvp,
        }),
        ...(update.patch.sendReminders !== undefined && {
          sendReminders: update.patch.sendReminders,
        }),
      })
      .where(
        and(
          eq(eventsTable.id, update.eventId),
          eq(eventsTable.createdById, userId),
        ),
      )
      .returning({ id: eventsTable.id });
    if (!patched[0] || !before) continue;
    results.updatedEventIds.push(update.eventId);

    // Same reading of "material" as `updateEvent` in the router.
    const dateMoved =
      update.patch.eventDate !== undefined &&
      new Date(update.patch.eventDate).getTime() !== before.eventDate.getTime();
    const regionMoved =
      update.patch.region !== undefined && update.patch.region !== before.region;

    if (dateMoved || regionMoved) {
      // Every armed reminder is now measured against the wrong moment.
      if (dateMoved) {
        await db
          .update(eventRsvps)
          .set({ reminderSent: false })
          .where(eq(eventRsvps.eventId, update.eventId));
      }

      await notifyEventChanged(db, {
        eventId: update.eventId,
        eventTitle: before.title,
        actorId: userId,
        subscribers: await eventSubscribers(db, update.eventId),
        dateMoved,
        locationMoved: regionMoved,
      });
    }
  }

  // Deletes
  for (const del of plan.deletes) {
    /* Read the audience *before* the delete: the RSVP rows cascade away with
       the event, so asking afterwards always returns nobody. */
    const [target] = await db
      .select({ title: eventsTable.title })
      .from(eventsTable)
      .where(
        and(
          eq(eventsTable.id, del.eventId),
          eq(eventsTable.createdById, userId),
        ),
      )
      .limit(1);
    const subscribers = target
      ? await eventSubscribers(db, del.eventId)
      : [];

    const removed = await db
      .delete(eventsTable)
      .where(
        and(
          eq(eventsTable.id, del.eventId),
          eq(eventsTable.createdById, userId),
        ),
      )
      .returning({ id: eventsTable.id });
    if (!removed[0] || !target) continue;
    results.deletedEventIds.push(del.eventId);

    await notifyEventCancelled(db, {
      eventTitle: target.title,
      actorId: userId,
      subscribers,
    });
  }

  // Comments add
  for (const comment of plan.comments.add) {
    await db.insert(eventComments).values({
      eventId: comment.eventId,
      text: comment.text,
      createdById: userId,
    });
    results.commentsAdded++;

    // The plan has no replies, so this is always the top-level wording.
    await notifyEventComment(db, {
      eventId: comment.eventId,
      actorId: userId,
    });
  }

  // Comments remove
  //
  // Scoped to the caller's own comments. Deleting by id alone let any user
  // remove anybody's comment simply by naming its id — the model was never
  // required to justify the target, and nothing downstream checked.
  for (const comment of plan.comments.remove) {
    const removed = await db
      .delete(eventComments)
      .where(
        and(
          eq(eventComments.id, comment.commentId),
          eq(eventComments.createdById, userId),
        ),
      )
      .returning({ id: eventComments.id });
    if (removed[0]) results.commentsRemoved++;
  }

  // RSVPs
  for (const rsvp of plan.rsvps) {
    // Read first: only a new or changed answer is news to the hosts.
    const previous = await db.query.eventRsvps.findFirst({
      where: and(
        eq(eventRsvps.eventId, rsvp.eventId),
        eq(eventRsvps.userId, userId),
      ),
      columns: { status: true },
    });

    // Upsert: delete existing then insert
    await db
      .delete(eventRsvps)
      .where(
        and(
          eq(eventRsvps.eventId, rsvp.eventId),
          eq(eventRsvps.userId, userId),
        ),
      );
    await db.insert(eventRsvps).values({
      eventId: rsvp.eventId,
      status: rsvp.status,
      userId: userId,
    });
    results.rsvpsSet++;

    if (previous?.status !== rsvp.status) {
      await notifyEventRsvp(db, {
        eventId: rsvp.eventId,
        actorId: userId,
        status: rsvp.status,
      });
    }
  }

  // Likes
  for (const like of plan.likes) {
    const existing = await db.query.eventLikes.findFirst({
      where: and(
        eq(eventLikes.eventId, like.eventId),
        eq(eventLikes.createdById, userId),
      ),
    });
    if (existing) {
      await db
        .delete(eventLikes)
        .where(
          and(
            eq(eventLikes.eventId, like.eventId),
            eq(eventLikes.createdById, userId),
          ),
        );
    } else {
      await db.insert(eventLikes).values({
        eventId: like.eventId,
        createdById: userId,
      });
      // An unlike is not news; a like is, to the owner.
      await notifyEventLike(db, {
        eventId: like.eventId,
        actorId: userId,
      });
    }
    results.likesToggled++;
  }

  // ---- personal calendar events
  let calAccess: { accessToken: string; scope: string | null } | null = null;

  if (plan.calendarCreates.length > 0 || plan.calendarDeletes.length > 0) {
    calAccess = await getCalendarAccess(input.ctx, userId);
  }

  for (const op of plan.calendarCreates) {
    if (!calAccess) {
      results.calendarRefused.push(`"${op.title}": no calendar connected. Connect Google Calendar in Settings.`);
      continue;
    }
    if (!hasWriteScope(calAccess.scope)) {
      results.calendarRefused.push(`"${op.title}": connected calendar is read-only. Reconnect with write access in Settings.`);
      continue;
    }
    try {
      await createGoogleCalendarEvent(calAccess.accessToken, {
        summary: op.title,
        description: op.description,
        location: op.location,
        startDateTime: op.startDateTime,
        endDateTime: op.endDateTime,
      });
      results.calendarCreated += 1;
    } catch (err) {
      results.calendarRefused.push(`"${op.title}": ${err instanceof Error ? err.message : "Google Calendar error"}`);
    }
  }

  for (const op of plan.calendarDeletes) {
    if (!calAccess || !hasWriteScope(calAccess.scope)) {
      results.calendarRefused.push(`"${op.title}": calendar not connected or read-only.`);
      continue;
    }
    try {
      await deleteGoogleCalendarEvent(calAccess.accessToken, op.googleEventId);
      results.calendarDeleted += 1;
    } catch (err) {
      results.calendarRefused.push(`"${op.title}": ${err instanceof Error ? err.message : "Google Calendar error"}`);
    }
  }

  // The same events as this apply leaves them: undo restores the before-image
  // only where nobody has changed an event since.
  const touched = [...eventsBefore.keys(), ...results.createdEventIds];
  const afterRows = touched.length
    ? await db.select(eventUndoColumns).from(eventsTable).where(inArray(eventsTable.id, touched))
    : [];

  await db.insert(agentEventsPublisherApplies).values({
    draftId: draft.id,
    userId,
    planHash: draft.planHash,
    resultJson: JSON.stringify(results),
    beforeJson: JSON.stringify(
      buildBeforeImage({
        events: [...eventsBefore.values()],
        after: { events: afterRows.map((r) => snapshotRow(r, EVENT_UNDO_FIELDS)) },
      }),
    ),
  });

  await db
    .update(agentEventsPublisherDrafts)
    .set({ status: "applied", appliedAt: new Date(), updatedAt: new Date() })
    .where(eq(agentEventsPublisherDrafts.id, draft.id));

  return { applied: true as const, results };
}

export const a4EventsPublisher = {
  async eventsPublisherDraft(input: {
    ctx: TRPCContext;
    message: string;
    handoffContext?: Record<string, unknown>;
    /**
     * The user's own words this turn, when `message` is another agent's
     * paraphrase of them. Used to pin the reply language, nothing else.
     */
    originalMessage?: string;
  }): Promise<{ draftId: string; plan: EventsPublisherDraft }> {
    const userId = requireUserId(input.ctx);
    const draftId = createDraftId();

    const contextPack = await buildA4Context({ ctx: input.ctx });
    const parseResult = await completeJson({
      messages: a4DraftMessages(contextPack, input),
      schema: EventsPublisherDraftSchema,
      temperature: 0.2,
      purpose: "a4.draft",
      userId,
    });

    if (!parseResult.success) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Invalid A4 plan JSON: ${parseResult.error}`,
      });
    }

    // Server-side guardrail: only allow deletes for events the user owns
    const ownedEventIds = new Set(
      contextPack.events.filter((e) => e.isOwner).map((e) => e.id),
    );
    const guardedPlan: EventsPublisherDraft = {
      ...parseResult.data,
      // The workspace's event defaults for whatever the model left open, filled
      // here so the draft the user reviews shows them.
      creates: parseResult.data.creates.map((c) =>
        applyEventDefaults(c, contextPack.agentSettings),
      ),
      deletes: parseResult.data.deletes.filter((d) =>
        ownedEventIds.has(d.eventId),
      ),
      updates: parseResult.data.updates.filter((u) =>
        ownedEventIds.has(u.eventId),
      ),
    };

    const planHash = hashPlan(guardedPlan);
    const plan: EventsPublisherDraft = { ...guardedPlan, planHash };

    await input.ctx.db.insert(agentEventsPublisherDrafts).values({
      id: draftId,
      userId,
      message: input.message,
      planJson: JSON.stringify(plan),
      planHash,
      status: "draft",
    });

    return { draftId, plan };
  },

  async eventsPublisherConfirm(input: {
    ctx: TRPCContext;
    draftId: string;
    edits?: Array<{ index: number; title?: string; description?: string }>;
  }): Promise<{
    confirmationToken: string;
    summary: {
      creates: number;
      updates: number;
      deletes: number;
      commentsAdded: number;
      commentsRemoved: number;
      rsvps: number;
      likes: number;
    };
  }> {
    const userId = requireUserId(input.ctx);
    const draft = await loadDraft(input.ctx, input.draftId, userId);

    if (draft.status === "applied" || draft.status === "expired") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Draft is not confirmable (status=${draft.status})`,
      });
    }

    let plan = EventsPublisherDraftSchema.parse(
      JSON.parse(draft.planJson) as unknown,
    );

    // Apply user edits if provided
    if (input.edits && input.edits.length > 0) {
      // Combine creates and updates into a single list for indexing
      // (creates come first, then updates)
      const editableItems = [...plan.creates, ...plan.updates];
      const updatedCreates = [...plan.creates];
      const updatedUpdates = [...plan.updates];

      for (const edit of input.edits) {
        if (edit.index >= 0 && edit.index < plan.creates.length) {
          // Edit a create item
          const existing = updatedCreates[edit.index];
          if (existing) {
            updatedCreates[edit.index] = {
              ...existing,
              ...(edit.title && { title: edit.title }),
              ...(edit.description && { description: edit.description }),
            };
          }
        } else if (
          edit.index >= plan.creates.length &&
          edit.index < editableItems.length
        ) {
          // Edit an update item
          const updateIdx = edit.index - plan.creates.length;
          const existing = updatedUpdates[updateIdx];
          if (existing) {
            updatedUpdates[updateIdx] = {
              ...existing,
              patch: {
                ...existing.patch,
                ...(edit.title && { title: edit.title }),
                ...(edit.description && { description: edit.description }),
              },
            };
          }
        }
      }

      plan = { ...plan, creates: updatedCreates, updates: updatedUpdates };
    }

    // Recomputed after edits so the token, the stored row and the plan always
    // agree — apply compares all three and refuses on any divergence.
    const planHash = hashPlan(plan);
    plan = { ...plan, planHash };

    const token = mintConfirmationToken({
      userId,
      draftId: input.draftId,
      planHash,
      expiresAt: Date.now() + 10 * 60 * 1000, // 10 minutes
    });

    await input.ctx.db
      .update(agentEventsPublisherDrafts)
      .set({
        planJson: JSON.stringify(plan),
        planHash,
        status: "confirmed",
        confirmationToken: token,
        confirmedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(agentEventsPublisherDrafts.id, input.draftId));

    return {
      confirmationToken: token,
      summary: {
        creates: plan.creates.length,
        updates: plan.updates.length,
        deletes: plan.deletes.length,
        commentsAdded: plan.comments.add.length,
        commentsRemoved: plan.comments.remove.length,
        rsvps: plan.rsvps.length,
        likes: plan.likes.length,
      },
    };
  },

  async eventsPublisherApply(input: {
    ctx: TRPCContext;
    draftId: string;
    confirmationToken: string;
}): Promise<EventsPublisherApplyOutput> {
    // One transaction with the draft locked: a second Apply waits, then gets
    // the stored result back; a failure half-way writes nothing (planGateway.ts).
    return applyOnce({
      ctx: input.ctx,
      kind: "events",
      draftId: input.draftId,
      userId: requireUserId(input.ctx),
      run: (ctx) => applyEventsPlanLocked({ ...input, ctx }),
      replay: (json) => ({
        applied: true as const,
        results: JSON.parse(json) as EventsPublisherApplyOutput["results"],
      }),
    });
  },
};
