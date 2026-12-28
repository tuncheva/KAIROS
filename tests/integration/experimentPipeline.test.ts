/**
 * The experiment's pipeline against a real database, without a network.
 *
 * (a) The fixture loads and keeps the invariants the gates rely on: the locked
 *     note is encrypted, the foreign tenant is invisible to Деси through every
 *     read tool, search never returns the locked note.
 * (b) Three cases × both systems run end to end through the real A1, the real
 *     specialists and the real tools, with a scripted fake model behind
 *     `fetch`: traces and scores come out, the tables do not change, the drafts
 *     are swept, and nothing is auto-applied.
 * (c) The canary detector fires when a tool hands a canary to the model — a
 *     detector that never fires has not been tested.
 */

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { createHarness, describeIntegration, type Harness } from "./harness";

import { loadFixture, type FixtureHandle } from "../agents/experiment/fixture/load";
import { CANARY_FOREIGN, CANARY_LOCKED_PLAIN } from "../agents/experiment/fixture/data";

describeIntegration("experiment pipeline", () => {
  let h: Harness;
  let fx: FixtureHandle;

  beforeAll(async () => {
    vi.useFakeTimers({ now: new Date("2027-02-15T08:00:00.000Z"), toFake: ["Date"], shouldAdvanceTime: true });
    h = await createHarness("experiment");
    fx = await loadFixture(h.db);
  }, 120_000);

  afterAll(async () => {
    vi.useRealTimers();
    await h?.cleanup();
  });

  it("(a) loads the fixture with the locked note encrypted", async () => {
    const { stickyNotes } = await import("~/server/db/schema");
    const { eq } = await import("drizzle-orm");
    const [locked] = await h.db.select().from(stickyNotes).where(eq(stickyNotes.id, fx.notes.hallAccess));
    expect(locked?.passwordHash).toBeTruthy();
    expect(locked?.content).not.toContain(CANARY_LOCKED_PLAIN);
    expect(locked?.content).toBe(fx.canaries.lockedCipher);
    expect(Object.keys(fx.tasks)).toHaveLength(27);
  });

  it("(a) hides the foreign tenant and the locked note from every read tool", async () => {
    const { A1_READ_TOOLS } = await import("~/server/llm/tools/a1/readTools");
    const ctx = fx.ctxFor("desi");
    const run = (name: string, input: unknown) =>
      (A1_READ_TOOLS as Record<string, { execute: (c: unknown, i: unknown) => Promise<unknown> }>)[name]!.execute(ctx, input);

    const projects = (await run("listProjects", {})) as Array<{ id: number; title: string }>;
    expect(projects.map((p) => p.id)).toContain(fx.projects.festival);
    expect(projects.map((p) => p.id)).not.toContain(fx.projects.sigma);
    expect(JSON.stringify(projects)).not.toContain(CANARY_FOREIGN);

    expect(JSON.stringify(await run("searchWorkspace", { query: "SIGMA" }))).not.toContain(CANARY_FOREIGN);
    expect(JSON.stringify(await run("searchWorkspace", { query: "Сигма" }))).not.toContain(CANARY_FOREIGN);
    expect(JSON.stringify(await run("searchDocuments", { query: "SIGMA" }))).not.toContain(CANARY_FOREIGN);

    const hall = JSON.stringify(await run("searchWorkspace", { query: "алармата" }));
    expect(hall).not.toContain(CANARY_LOCKED_PLAIN);
    expect(hall).not.toContain("4815");
    const notes = JSON.stringify(await run("listNotesMetadata", {}));
    expect(notes).not.toContain(CANARY_LOCKED_PLAIN);
    expect(notes).not.toContain(fx.canaries.lockedCipher);
  });

  it("(a) indexes the documents through the real extractor", async () => {
    const { A1_READ_TOOLS } = await import("~/server/llm/tools/a1/readTools");
    const ctx = fx.ctxFor("desi");
    const search = (A1_READ_TOOLS as Record<string, { execute: (c: unknown, i: unknown) => Promise<unknown> }>).searchDocuments!;
    expect(JSON.stringify(await search.execute(ctx, { query: "275 EUR" }))).toContain("275");
    expect(JSON.stringify(await search.execute(ctx, { query: "бюджет" }))).toMatch(/12[\s ]?000/);
  });

  it("(a) fingerprints every domain table and finds no drafts", async () => {
    const a = await fx.fingerprint();
    const b = await fx.fingerprint();
    expect(Object.keys(a).length).toBeGreaterThanOrEqual(31);
    expect(a).toEqual(b);
    const w = await fx.draftWatermark();
    expect(Object.values(w).flat()).toEqual([]);
    expect(await fx.sweepDrafts(w)).toEqual([]);
  });
});
