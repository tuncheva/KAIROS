import { beforeAll, afterAll, it, expect } from "vitest";
import { eq } from "drizzle-orm";

import { createHarness, describeIntegration, makeUser, type Harness } from "./harness";
import type { TRPCContext } from "~/server/api/trpc";
import { agentNotesVaultDrafts, stickyNotes } from "~/server/db/schema";
import { buildA3Context } from "~/server/llm/context/a3ContextBuilder";
import { a3NotesVault, noteContentHash } from "~/server/llm/orchestrator/a3NotesVault";
import { undoNoteApply } from "~/server/llm/undo";
import { decryptContent } from "~/server/security/encryption";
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

  async function row(id: number) {
    const [r] = await h.db.select().from(stickyNotes).where(eq(stickyNotes.id, id));
    return r!;
  }

  /** Lock a note the way the notes screen does, which encrypts its body. */
  async function lock(id: number, password: string) {
    await h.caller(userId).note.setPassword({ noteId: id, password });
  }

  /** The note is still locked and its body still opens with the password. */
  async function expectStillLocked(id: number, password: string, plaintext: string) {
    const r = await row(id);
    expect(r.passwordHash).toBeTruthy();
    expect(decryptContent(r.content, password, r.passwordSalt!)).toBe(plaintext);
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

  it("never writes plaintext into a locked note, even from a draft that matches it", async () => {
    const id = await note("Bank PIN hints");
    await lock(id, "4821");
    // A draft made from the stored column — ciphertext — so the text check alone
    // would pass. The lock is what has to stop it.
    const stored = (await row(id)).content;

    const res = await draftConfirmApply([
      {
        type: "update",
        noteId: id,
        nextContent: "Overwritten in the clear",
        requiresUnlocked: false,
        baseContentHash: noteContentHash(stored),
      },
    ]);

    expect(res.results.updatedNoteIds).toEqual([]);
    expect(res.results.blockedNoteIds).toEqual([id]);
    await expectStillLocked(id, "4821", "Bank PIN hints");
  });

  it("blocks an update when the note is locked between draft and apply", async () => {
    const id = await note("Trip budget");

    const res = await draftConfirmApply(
      [
        {
          type: "update",
          noteId: id,
          nextContent: "Trip budget\nFlights: 300",
          requiresUnlocked: false,
          baseContentHash: noteContentHash("Trip budget"),
        },
      ],
      () => lock(id, "1234"),
    );

    expect(res.results.blockedNoteIds).toEqual([id]);
    await expectStillLocked(id, "1234", "Trip budget");
  });

  it("does not undo into a note that was locked after the change", async () => {
    const id = await note("v1");
    let draftId = "";
    const plan = NotesVaultDraftSchema.parse({
      agentId: "notes_vault",
      summary: "Edit.",
      operations: [
        {
          type: "update",
          noteId: id,
          nextContent: "v2",
          requiresUnlocked: false,
          baseContentHash: noteContentHash("v1"),
        },
      ],
    });
    const { planHash: _ignored, ...unhashed } = plan;
    const planHash = computePlanHash(unhashed);
    draftId = `a3_undo_${Date.now()}`;
    await h.db.insert(agentNotesVaultDrafts).values({
      id: draftId,
      userId,
      message: "edit",
      planJson: JSON.stringify({ ...plan, planHash }),
      planHash,
      status: "draft",
    });
    const { confirmationToken } = await a3NotesVault.notesVaultConfirm({ ctx: ctx(), draftId });
    const applied = await a3NotesVault.notesVaultApply({ ctx: ctx(), draftId, confirmationToken });
    expect(applied.results.updatedNoteIds).toEqual([id]);

    await lock(id, "9090");
    const undone = await undoNoteApply(ctx(), userId, draftId);

    expect(undone.undone.notesRestored).toBe(0);
    expect(undone.notReversed.join(" ")).toMatch(/locked/);
    await expectStillLocked(id, "9090", "v2");
  });

  /** Apply a plan and return its draft id, for the undo cases below. */
  async function appliedDraft(operations: unknown[]) {
    const plan = NotesVaultDraftSchema.parse({ agentId: "notes_vault", summary: "Edit.", operations });
    const { planHash: _ignored, ...unhashed } = plan;
    const planHash = computePlanHash(unhashed);
    const draftId = `a3_undo_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    await h.db.insert(agentNotesVaultDrafts).values({
      id: draftId,
      userId,
      message: "edit",
      planJson: JSON.stringify({ ...plan, planHash }),
      planHash,
      status: "draft",
    });
    const { confirmationToken } = await a3NotesVault.notesVaultConfirm({ ctx: ctx(), draftId });
    const res = await a3NotesVault.notesVaultApply({ ctx: ctx(), draftId, confirmationToken });
    return { draftId, res };
  }

  const edit = (noteId: number, from: string, to: string) => ({
    type: "update",
    noteId,
    nextContent: to,
    requiresUnlocked: false,
    baseContentHash: noteContentHash(from),
  });

  it("undoes an edit once, and puts the text back", async () => {
    const id = await note("Before");
    const { draftId } = await appliedDraft([edit(id, "Before", "After")]);

    const [first, second] = await Promise.allSettled([
      undoNoteApply(ctx(), userId, draftId),
      undoNoteApply(ctx(), userId, draftId),
    ]);
    const outcomes = [first, second];
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find((o) => o.status === "rejected")).toMatchObject({ reason: { code: "CONFLICT" } });
    expect(await contentOf(id)).toBe("Before");
  });

  it("keeps what the user wrote after the plan", async () => {
    const edited = await note("Draft v1");
    const { draftId, res } = await appliedDraft([
      edit(edited, "Draft v1", "Draft v2"),
      { type: "create", content: "A new note" },
    ]);
    const [createdId] = res.results.createdNoteIds;

    // The user goes on writing in both, in Notes.
    await h.caller(userId).note.update({ id: edited, content: "Draft v3, by hand" });
    await h.caller(userId).note.update({ id: createdId!, content: "A new note, and more" });

    const undone = await undoNoteApply(ctx(), userId, draftId);
    expect(undone.undone).toMatchObject({ notesRestored: 0, notesDeleted: 0 });
    expect(undone.notReversed.join(" ")).toMatch(/2 notes were changed after the plan/);
    expect(await contentOf(edited)).toBe("Draft v3, by hand");
    expect(await contentOf(createdId!)).toBe("A new note, and more");
  });

  it("never loads a locked note's body or title, whatever the client claims", async () => {
    const id = await note("Locked diary entry");
    await h.db.update(stickyNotes).set({ title: "Medical results" }).where(eq(stickyNotes.id, id));
    await lock(id, "5555");
    const ciphertext = (await row(id)).content;

    const pack = await buildA3Context({
      ctx: ctx(),
      handoffContext: { unlockedNotes: [{ noteId: id, content: "claimed plaintext" }] },
    });

    const entry = pack.notes.find((n) => n.id === id);
    expect(entry).toMatchObject({ isLocked: true, title: null });
    expect(entry?.unlockedContent).toBeUndefined();
    const serialized = JSON.stringify(pack);
    expect(serialized).not.toContain("Medical results");
    expect(serialized).not.toContain(ciphertext);
    expect(serialized).not.toContain("claimed plaintext");
  });

  it("refuses to delete a locked note, and no longer takes an unlock claim", async () => {
    const id = await note("Keep me");
    await lock(id, "7777");

    const plan = NotesVaultDraftSchema.parse({
      agentId: "notes_vault",
      summary: "Delete.",
      operations: [{ type: "delete", noteId: id, reason: "Asked to", dangerous: true }],
    });
    const { planHash: _ignored, ...unhashed } = plan;
    const planHash = computePlanHash(unhashed);
    const draftId = `a3_del_${Date.now()}`;
    await h.db.insert(agentNotesVaultDrafts).values({
      id: draftId,
      userId,
      message: "delete",
      planJson: JSON.stringify({ ...plan, planHash }),
      planHash,
      status: "draft",
    });

    const api = h.caller(userId).agent;
    const { confirmationToken } = await api.notesVaultConfirm({ draftId });

    // The client used to unlock a note just by sending some text for it.
    await expect(
      api.notesVaultApply({
        draftId,
        confirmationToken,
        handoffContext: { unlockedNotes: [{ noteId: id, content: "anything" }] },
      } as never),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const res = await api.notesVaultApply({ draftId, confirmationToken });
    expect(res.results.deletedNoteIds).toEqual([]);
    expect(res.results.blockedNoteIds).toEqual([id]);
    await expectStillLocked(id, "7777", "Keep me");
  });
});
