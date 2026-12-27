/**
 * `pnpm db:seed` (scripts/seed-demo.ts) on a freshly migrated schema: the demo
 * workspace `pnpm bootstrap` ends with, built through the real procedures.
 *
 * The geocoder and the realtime publisher are stubbed. One would query a public
 * map service from CI; the other posts to whatever listens on the ws-server port.
 */
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { aiConversations, aiFindings, aiMessages, aiSchedules, projects, tasks, users } from "~/server/db/schema";

import type * as SeedModule from "../../scripts/seed-demo";
import type { SeedResult } from "../../scripts/seed-demo";
import type * as Geocode from "~/server/geo/geocode";
import { createHarness, describeIntegration, type Harness } from "./harness";

vi.mock("~/server/geo/geocode", async (importOriginal) => ({
  ...(await importOriginal<typeof Geocode>()),
  geocodePlace: vi.fn(() => Promise.resolve(null)),
}));

vi.mock("~/server/redis/publisher", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [name, typeof value === "function" ? vi.fn() : value]),
  );
});

describeIntegration("demo seed", () => {
  let harness: Harness;
  let seedDemo: typeof SeedModule.seedDemo;
  let first: Extract<SeedResult, { created: true }>;
  const quiet = { log: () => undefined };

  beforeAll(async () => {
    harness = await createHarness("seed");
    ({ seedDemo } = await import("../../scripts/seed-demo"));
    const result = await seedDemo(quiet);
    if (!result.created) throw new Error("the seed did not create the demo workspace");
    first = result;
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it("creates the five demo accounts and the two projects", async () => {
    const accounts = await harness.db
      .select({ email: users.email })
      .from(users)
      .where(inArray(users.id, Object.values(first.userIds)));
    expect(accounts.map((a) => a.email).sort()).toEqual(
      ["desi", "elena", "ivan", "maria", "petar"].map((k) => `${k}@demo.kairos.local`),
    );

    const owned = await harness.db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.organizationId, first.organizationId));
    expect(owned).toHaveLength(2);
  });

  it("switches on Деси's daily brief and risk radar", async () => {
    const schedules = await harness.db
      .select({ kind: aiSchedules.kind, enabled: aiSchedules.enabled, hourLocal: aiSchedules.hourLocal })
      .from(aiSchedules)
      .where(eq(aiSchedules.userId, first.userIds.desi));
    expect(schedules.sort((a, b) => a.kind.localeCompare(b.kind))).toEqual([
      { kind: "daily_brief", enabled: true, hourLocal: 7 },
      { kind: "risk_radar", enabled: true, hourLocal: 7 },
    ]);
  });

  it("leaves radar findings on the dashboard, and only true ones", async () => {
    const open = await harness.db
      .select({ kind: aiFindings.kind, title: aiFindings.title })
      .from(aiFindings)
      .where(and(eq(aiFindings.userId, first.userIds.desi), eq(aiFindings.status, "open")));

    expect(open.length).toBe(first.findings);
    // The festival's robotics registration is blocked.
    expect(open.map((f) => f.kind)).toContain("blocked_tasks");
    // Both projects finished something within the fortnight.
    expect(open.map((f) => f.kind)).not.toContain("stalled_project");
  });

  it("stores no AI conversation: nothing a model did not write looks like its reply", async () => {
    const demo = Object.values(first.userIds);
    const conversations = await harness.db
      .select({ id: aiConversations.id })
      .from(aiConversations)
      .where(inArray(aiConversations.userId, demo));
    expect(conversations).toEqual([]);

    const messages = await harness.db
      .select({ id: aiMessages.id })
      .from(aiMessages)
      .innerJoin(aiConversations, eq(aiConversations.id, aiMessages.conversationId))
      .where(inArray(aiConversations.userId, demo));
    expect(messages).toEqual([]);
  });

  it("dates the completed tasks, which task.create leaves empty", async () => {
    const done = await harness.db
      .select({ title: tasks.title, completedAt: tasks.completedAt, completedById: tasks.completedById })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(and(eq(projects.organizationId, first.organizationId), eq(tasks.status, "completed")));

    expect(done).toHaveLength(3);
    for (const task of done) {
      expect(task.completedAt, task.title).toBeInstanceOf(Date);
      expect(task.completedAt!.getTime()).toBeLessThan(Date.now());
      expect(task.completedById, task.title).toBeTruthy();
    }
  });

  it("refuses to seed twice, and --reset recreates the workspace", async () => {
    expect(await seedDemo(quiet)).toEqual({ created: false });

    const again = await seedDemo({ ...quiet, reset: true });
    expect(again.created).toBe(true);
    if (!again.created) return;
    expect(again.userIds.desi).not.toBe(first.userIds.desi);

    const leftovers = await harness.db
      .select({ id: users.id })
      .from(users)
      .where(inArray(users.id, Object.values(first.userIds)));
    expect(leftovers).toEqual([]);
    // A full seed takes about 15 s here; leave room for a slower CI runner.
  }, 120_000);
});
