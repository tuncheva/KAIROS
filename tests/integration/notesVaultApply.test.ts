import { beforeAll, afterAll, it, expect } from "vitest";
import { eq } from "drizzle-orm";

import { createHarness, describeIntegration, makeUser, type Harness } from "./harness";
import type { TRPCContext } from "~/server/api/trpc";
import { agentNotesVaultDrafts, stickyNotes } from "~/server/db/schema";
import { a3NotesVault, noteContentHash } from "~/server/llm/orchestrator/a3NotesVault";
import { computePlanHash } from "~/server/llm/orchestrator/shared";
import { NotesVaultDraftSchema } from "~/server/llm/schemas/a3NotesVaultSchemas";

/**
 * What A3's apply writes into a note, against a real database.
 *
 * No model: drafts are stored the way the draft step leaves them, then confirmed
 * and applied through the orchestrator. The hash check runs twice — once in JS
 * and once inside the UPDATE, where Postgres computes it — so this is also the
 * test that the two hashes agree.
 */
describeIntegration("A3 apply writes only over the text it was drafted from", () => {
  let h: Harness;
  let userId: string;

  const ctx = () =>
    ({
      db: h.db,
      session: { user: { id: userId }, expires: "2099-01-01T00:00:00.000Z" },
      headers: new Headers(),
    }) as unknown as TRPCContext;

  async function note(content: string) {
    const [row] = await h.db
      .insert(stickyNotes)
      .values({ content, createdById: userId, shareStatus: "private" })
      .returning({ id: stickyNotes.id });
    return row!.id;
  }

  async function contentOf(id: number) {
    const [row] = await h.db
      .select({ content: stickyNotes.content })
      .from(stickyNotes)
      .where(eq(stickyNotes.id, id));
    return row?.content;
  }

  /** Store a draft as the draft step would, then confirm and apply it. */
  async function draftConfirmApply(operations: unknown[], beforeApply?: () => Promise<void>) {
    const plan = NotesVaultDraftSchema.parse({
      agentId: "notes_vault",
      summary: "Edit.",
      operations,
    });
    const { planHash: _ignored, ...unhashed } = plan;
    const planHash = computePlanHash(unhashed);
    const draftId = `a3_apply_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    await h.db.insert(agentNotesVaultDrafts).values({
      id: draftId,
      userId,
      message: "edit",
      planJson: JSON.stringify({ ...plan, planHash }),
      planHash,
      status: "draft",
    });
    const { confirmationToken } = await a3NotesVault.notesVaultConfirm({ ctx: ctx(), draftId });
    await beforeApply?.();
    return a3NotesVault.notesVaultApply({ ctx: ctx(), draftId, confirmationToken });
  }

  beforeAll(async () => {
    h = await createHarness("a3apply");
    userId = (await makeUser(h.db)).id;
  }, 180_000);

  afterAll(async () => {
    await h?.cleanup();
  });

  it("applies an update drafted from the note's current text", async () => {
    // Cyrillic and an emoji: the JS and Postgres hashes must agree on UTF-8.
    const base = "Купи:\n- мляко 🥛\n- хляб";
    const id = await note(base);

    const res = await draftConfirmApply([
      {
        type: "update",
        noteId: id,
        nextContent: `${base}\n- масло`,
        requiresUnlocked: false,
        baseContentHash: noteContentHash(base),
      },
    ]);

    expect(res.results.updatedNoteIds).toEqual([id]);
    expect(res.results.blockedNoteIds).toEqual([]);
    expect(await contentOf(id)).toBe(`${base}\n- масло`);
  });

  it("keeps an edit made after the draft, and reports the update as blocked", async () => {
    const id = await note("Milk\nEggs");

    const res = await draftConfirmApply(
      [
        {
          type: "update",
          noteId: id,
          nextContent: "Milk\nEggs\nButter",
          requiresUnlocked: false,
          baseContentHash: noteContentHash("Milk\nEggs"),
        },
      ],
      // The user edits the note by hand while the plan waits.
      async () => {
        await h.db
          .update(stickyNotes)
          .set({ content: "Milk\nEggs\nCheese" })
          .where(eq(stickyNotes.id, id));
      },
    );

    expect(res.results.updatedNoteIds).toEqual([]);
    expect(res.results.blockedNoteIds).toEqual([id]);
    expect(await contentOf(id)).toBe("Milk\nEggs\nCheese");
  });

  it("blocks an update drafted without seeing the note (no base hash)", async () => {
    const id = await note("Long list\nwith many lines");

    const res = await draftConfirmApply([
      { type: "update", noteId: id, nextContent: "Only the new line", requiresUnlocked: false },
    ]);

    expect(res.results.blockedNoteIds).toEqual([id]);
    expect(await contentOf(id)).toBe("Long list\nwith many lines");
  });

  it("does not count an update to someone else's note as done", async () => {
    const otherId = (await makeUser(h.db)).id;
    const [row] = await h.db
      .insert(stickyNotes)
      .values({ content: "Theirs", createdById: otherId, shareStatus: "private" })
      .returning({ id: stickyNotes.id });

    const res = await draftConfirmApply([
      {
        type: "update",
        noteId: row!.id,
        nextContent: "Mine now",
        requiresUnlocked: false,
        baseContentHash: noteContentHash("Theirs"),
      },
    ]);

    expect(res.results.updatedNoteIds).toEqual([]);
    expect(res.results.blockedNoteIds).toEqual([row!.id]);
    expect(await contentOf(row!.id)).toBe("Theirs");
  });
});
