import { beforeAll, afterAll, it, expect } from "vitest";

import { createHarness, describeIntegration, makeUser, type Harness } from "./harness";
import { stickyNotes } from "~/server/db/schema";

/**
 * Saving a locked note checks its password, and that check is throttled.
 *
 * Every save of a locked note carries the password, so the budget counts only
 * wrong ones: an owner can keep saving, while someone holding a write share and
 * guessing the PIN is stopped after five misses. New passwords need four digits.
 */
describeIntegration("note password checks on save", () => {
  let h: Harness;
  let ownerId: string;
  let noteId: number;

  beforeAll(async () => {
    h = await createHarness("notepwthrottle");
    ownerId = (await makeUser(h.db)).id;
    const [row] = await h.db
      .insert(stickyNotes)
      .values({ content: "secret", createdById: ownerId, shareStatus: "private" })
      .returning({ id: stickyNotes.id });
    noteId = row!.id;
    await h.caller(ownerId).note.setPassword({ noteId, password: "4826" });
  }, 180_000);

  afterAll(async () => {
    await h?.cleanup();
  });

  it("keeps saving with the right password", async () => {
    for (let i = 0; i < 7; i++) {
      await h.caller(ownerId).note.update({ id: noteId, content: `draft ${i}`, password: "4826" });
    }
  });

  it("stops checking after five wrong passwords", async () => {
    const caller = h.caller(ownerId);
    for (let i = 0; i < 5; i++) {
      await expect(
        caller.note.update({ id: noteId, content: "guess", password: `000${i}` }),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    }
    await expect(
      caller.note.update({ id: noteId, content: "guess", password: "4826" }),
    ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  });

  it("refuses a new password shorter than four digits", async () => {
    const [row] = await h.db
      .insert(stickyNotes)
      .values({ content: "other", createdById: ownerId, shareStatus: "private" })
      .returning({ id: stickyNotes.id });
    await expect(
      h.caller(ownerId).note.setPassword({ noteId: row!.id, password: "123" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      h.caller(ownerId).note.create({ content: "x", password: "12" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});
