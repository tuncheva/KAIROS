import { beforeAll, afterAll, it, expect } from "vitest";
import { eq } from "drizzle-orm";

import { createHarness, describeIntegration, makeUser, type Harness } from "./harness";
import type { TRPCContext } from "~/server/api/trpc";
import { stickyNotes } from "~/server/db/schema";
import { resolvePageContext } from "~/server/llm/context/pageContext";
import { LOCKED_NOTE_TITLE, pageContextMessages, pageHandoffContext } from "~/server/llm/prompts/pageContext";
import {
  getCalendarRangeTool,
  listNotesMetadataTool,
} from "~/server/llm/tools/a1/workspaceTools";

/**
 * A locked note's title never reaches a model.
 *
 * The body is encrypted, the title is not — and the title is usually the line
 * that says what the body holds. Every path the concierge reads notes through is
 * checked here against a real row: the notes list, the calendar, and the page
 * the assistant was opened from.
 */
describeIntegration("locked note titles stay out of the prompt", () => {
  let h: Harness;
  let userId: string;
  let lockedId: number;
  let openId: number;
  const SECRET_TITLE = "Bank card PIN";
  const when = new Date("2026-12-28T09:00:00.000Z");

  const ctx = () =>
    ({
      db: h.db,
      session: { user: { id: userId }, expires: "2099-01-01T00:00:00.000Z" },
      headers: new Headers(),
    }) as unknown as TRPCContext;

  beforeAll(async () => {
    h = await createHarness("lockedtitles");
    userId = (await makeUser(h.db)).id;

    const [locked] = await h.db
      .insert(stickyNotes)
      .values({
        title: SECRET_TITLE,
        content: "1234",
        createdById: userId,
        shareStatus: "private",
        calendarDate: when,
      })
      .returning({ id: stickyNotes.id });
    lockedId = locked!.id;
    await h.caller(userId).note.setPassword({ noteId: lockedId, password: "2468" });

    const [open] = await h.db
      .insert(stickyNotes)
      .values({ title: "Groceries", content: "milk", createdById: userId, shareStatus: "private" })
      .returning({ id: stickyNotes.id });
    openId = open!.id;
  }, 180_000);

  afterAll(async () => {
    await h?.cleanup();
  });

  it("lists a locked note without its title", async () => {
    const rows = await listNotesMetadataTool.execute(ctx(), {});
    const locked = rows.find((r) => r.id === lockedId);
    expect(locked).toMatchObject({ title: LOCKED_NOTE_TITLE, locked: true, preview: null });
    expect(rows.find((r) => r.id === openId)).toMatchObject({ title: "Groceries", preview: "milk" });
    expect(JSON.stringify(rows)).not.toContain(SECRET_TITLE);
  });

  it("puts a locked note on the calendar without its title", async () => {
    const entries = await getCalendarRangeTool.execute(ctx(), {
      from: "2026-12-27",
      to: "2026-12-29",
    });
    expect(entries.find((e) => e.kind === "note" && e.id === lockedId)?.title).toBe(LOCKED_NOTE_TITLE);
    expect(JSON.stringify(entries)).not.toContain(SECRET_TITLE);
  });

  it("describes a locked page without its title, to A1 and to the sub-agents", async () => {
    const page = await resolvePageContext(ctx(), { kind: "note", id: lockedId });
    expect(page).toEqual({ kind: "note", id: lockedId, locked: true });

    const [message] = pageContextMessages(page);
    expect(message?.content).toContain(`note:${lockedId}`);
    expect(message?.content).not.toContain(SECRET_TITLE);
    expect(JSON.stringify(pageHandoffContext(page))).not.toContain(SECRET_TITLE);

    // And the stored row still has its title: only the model is kept from it.
    const [row] = await h.db.select().from(stickyNotes).where(eq(stickyNotes.id, lockedId));
    expect(row?.title).toBe(SECRET_TITLE);
  });
});
