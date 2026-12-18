import { readFileSync } from "node:fs";
import path from "node:path";
import argon2 from "argon2";
import { afterAll, beforeAll, expect, it } from "vitest";
import { and, count, eq, like } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { createHarness, describeIntegration, type Harness } from "./harness";
import {
  documentChunks,
  eventRsvps,
  events,
  organizationMembers,
  organizations,
  stickyNotes,
  taskDependencies,
  tasks,
  users,
} from "~/server/db/schema";
import {
  DEMO_ID_PREFIX,
  DEMO_LOGIN_EMAIL,
  type DemoWorkspace,
  demoDayShift,
  demoUserId,
  seedDemoWorkspace,
} from "~/server/demo/seedDemoWorkspace";
import { decryptContent } from "~/server/security/encryption";

/**
 * WP5: `pnpm db:seed:demo` writes the eval workspace into a real database —
 * the demo shows the agents on exactly the data the evaluation measured.
 */
const workspace = JSON.parse(
  readFileSync(
    path.resolve(process.cwd(), "tests/agents/evals/data/workspace.json"),
    "utf8",
  ),
) as DemoWorkspace;

const OPTIONS = { password: "demo-password-1", notePassword: "2468" };
// A fixed "today", 30 days after the workspace's own day.
const NOW = new Date(Date.parse(workspace.meta.now) + 30 * 24 * 60 * 60 * 1000);

describeIntegration("demo workspace seed (WP5)", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness("demo_seed");
  }, 120_000);

  afterAll(async () => {
    await h?.cleanup();
  });

  async function rows(table: PgTable) {
    const [row] = await h.db.select({ n: count() }).from(table);
    return row?.n ?? 0;
  }

  it("writes the whole workspace and can be run again without duplicating it", async () => {
    const first = await seedDemoWorkspace(h.db, workspace, {
      ...OPTIONS,
      now: NOW,
    });
    const second = await seedDemoWorkspace(h.db, workspace, {
      ...OPTIONS,
      now: NOW,
    });

    expect(second.counts).toEqual(first.counts);
    expect(first.dayShift).toBe(30);
    expect(first.counts.tasks).toBe(workspace.tasks.length);

    expect(await rows(tasks)).toBe(workspace.tasks.length);
    expect(await rows(stickyNotes)).toBe(workspace.notes.length);
    expect(await rows(events)).toBe(workspace.events.length);
    expect(await rows(organizations)).toBe(1);
    expect(await rows(organizationMembers)).toBe(workspace.members.length);
    expect(await rows(documentChunks)).toBe(
      workspace.documents.reduce((sum, d) => sum + d.chunks.length, 0),
    );
    expect(await rows(taskDependencies)).toBe(
      workspace.tasks.reduce((sum, t) => sum + t.blockedBy.length, 0),
    );
  });

  it("lets the presenter sign in and open the locked note", async () => {
    const [presenter] = await h.db
      .select()
      .from(users)
      .where(eq(users.email, DEMO_LOGIN_EMAIL));
    expect(presenter?.id).toBe(demoUserId(workspace.user.id));
    expect(presenter?.emailVerified).not.toBeNull();
    expect(await argon2.verify(presenter!.password!, OPTIONS.password)).toBe(
      true,
    );

    const locked = workspace.notes.find((n) => n.locked)!;
    const [note] = await h.db
      .select()
      .from(stickyNotes)
      .where(eq(stickyNotes.title, locked.title));
    expect(note?.passwordHash).toBeTruthy();
    expect(await argon2.verify(note!.passwordHash!, OPTIONS.notePassword)).toBe(
      true,
    );
    expect(
      decryptContent(note!.content, OPTIONS.notePassword, note!.passwordSalt!),
    ).toContain("Демо");
  });

  it("shifts dates by whole days and keeps RSVP counts", async () => {
    const source = workspace.tasks.find((t) => t.dueDate)!;
    const [task] = await h.db
      .select()
      .from(tasks)
      .where(eq(tasks.title, source.title));
    const expected = new Date(
      Date.parse(`${source.dueDate}T12:00:00Z`) + 30 * 86_400_000,
    );
    expect(task?.dueDate?.toISOString()).toBe(expected.toISOString());

    const busiest = [...workspace.events].sort(
      (a, b) => b.rsvps.going - a.rsvps.going,
    )[0]!;
    const [event] = await h.db
      .select()
      .from(events)
      .where(eq(events.title, busiest.title));
    const [going] = await h.db
      .select({ n: count() })
      .from(eventRsvps)
      .where(
        and(eq(eventRsvps.eventId, event!.id), eq(eventRsvps.status, "going")),
      );
    expect(going?.n).toBe(busiest.rsvps.going);
  });

  it("shows the presenter the workspace through the app's own routers", async () => {
    const presenter = demoUserId(workspace.user.id);
    const mine = await h.caller(presenter).project.getMyProjects();
    expect(mine.map((p) => p.title).sort()).toEqual(
      workspace.projects.map((p) => p.title).sort(),
    );
  });

  it("refuses to take over an address that belongs to a real account", async () => {
    await h.db.delete(users).where(like(users.id, `${DEMO_ID_PREFIX}%`));
    await h.db
      .insert(users)
      .values({ id: "someone-real", email: DEMO_LOGIN_EMAIL });

    await expect(
      seedDemoWorkspace(h.db, workspace, { ...OPTIONS, now: NOW }),
    ).rejects.toThrow(/non-demo account/);
    const [kept] = await h.db
      .select()
      .from(users)
      .where(eq(users.email, DEMO_LOGIN_EMAIL));
    expect(kept?.id).toBe("someone-real");
  });

  it("counts the shift from calendar days, not hours", () => {
    expect(
      demoDayShift(
        "2026-09-21T09:00:00.000Z",
        new Date("2026-09-22T00:30:00Z"),
      ),
    ).toBe(1);
    expect(
      demoDayShift(
        "2026-09-21T09:00:00.000Z",
        new Date("2026-09-21T23:59:00Z"),
      ),
    ).toBe(0);
  });
});
