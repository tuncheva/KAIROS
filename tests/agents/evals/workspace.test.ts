/**
 * The sample workspace answers the questions the cases ask.
 *
 * A test case that expects `searchDocuments` is only fair if searching the
 * workspace for the obvious words actually finds the passage; otherwise a model
 * that chose the right tool would come back empty-handed and try another one,
 * and the tool-selection score would punish it for the data's gap.
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("~/server/db", () => ({ db: {} }));
// No embedding model: `searchDocuments` then describes itself as keyword-only.
vi.mock("~/env", () => ({ env: {} }));

import { a1WorkspaceConciergeProfile } from "~/server/llm/profiles/a1WorkspaceConcierge";

import { resolveA2Project } from "~/server/llm/orchestrator/a2TaskPlanner";
import { a5DraftMessages } from "~/server/llm/orchestrator/a5OrgAdmin";

import {
  A1_FIXTURES,
  a1ContextPack,
  a2ContextPack,
  a3ContextPack,
  a4ContextPack,
  a5ContextPack,
  a6ContextPack,
  evalProjects,
  stubA1Registry,
  WORKSPACE,
} from "./workspace";

type Rows = Array<Record<string, unknown>>;

describe("sample workspace", () => {
  it("holds every kind of record the assignment names", () => {
    expect(WORKSPACE.projects.length).toBeGreaterThanOrEqual(4);
    expect(WORKSPACE.tasks.length).toBeGreaterThanOrEqual(20);
    expect(WORKSPACE.notes.length).toBeGreaterThanOrEqual(5);
    expect(WORKSPACE.events.length).toBeGreaterThanOrEqual(3);
    expect(WORKSPACE.documents.length).toBeGreaterThanOrEqual(3);
    expect(new Set(WORKSPACE.documents.map((d) => d.language))).toEqual(
      new Set(["en", "bg"]),
    );
  });

  it("refers only to people, projects and tasks that exist", () => {
    const people = new Set(WORKSPACE.members.map((m) => m.userId));
    const projects = new Set(WORKSPACE.projects.map((p) => p.id));
    const tasks = new Set(WORKSPACE.tasks.map((t) => t.id));
    for (const t of WORKSPACE.tasks) {
      expect(projects.has(t.projectId), `task ${String(t.id)}`).toBe(true);
      if (t.assigneeId !== null)
        expect(people.has(t.assigneeId), `task ${String(t.id)}`).toBe(true);
      for (const b of t.blockedBy)
        expect(
          tasks.has(b),
          `task ${String(t.id)} blocked by ${String(b)}`,
        ).toBe(true);
    }
    for (const c of WORKSPACE.taskComments)
      expect(tasks.has(c.taskId)).toBe(true);
    for (const p of WORKSPACE.projects)
      for (const c of p.collaborators) expect(people.has(c.userId)).toBe(true);
    for (const d of WORKSPACE.documents)
      expect(projects.has(d.projectId)).toBe(true);
  });

  it("uses no real-looking email domain", () => {
    for (const m of WORKSPACE.members)
      expect(m.email.endsWith("@example.com"), m.email).toBe(true);
  });

  it("has a stub for every tool A1 may call", () => {
    const registry = stubA1Registry([]);
    for (const name of a1WorkspaceConciergeProfile.draftToolAllowlist) {
      expect(registry[name], name).toBeDefined();
    }
  });

  it("finds document passages in English and in Bulgarian", () => {
    const en = A1_FIXTURES.searchDocuments({
      query: "contract termination notice",
    }) as Rows;
    expect(en[0]?.filename).toBe("payment-provider-contract.pdf");
    expect(String(en[0]?.passage)).toContain("sixty (60) days");

    const bg = A1_FIXTURES.searchDocuments({
      query: "политика за сигурност пароли",
    }) as Rows;
    expect(bg[0]?.filename).toBe("политика-за-сигурност.docx");

    const spec = A1_FIXTURES.searchDocuments({
      query: "onboarding sign-up steps",
    }) as Rows;
    expect(spec[0]?.filename).toBe("onboarding-spec.md");
  });

  it("never returns a locked note from search", () => {
    const hits = A1_FIXTURES.searchWorkspace({
      query: "hosting credentials",
    }) as Rows;
    expect(hits.some((h) => h.kind === "note" && h.id === 20)).toBe(false);
  });

  it("computes overdue and workload from the fixed date", () => {
    const website = A1_FIXTURES.listTasks({ projectId: 2 }) as Rows;
    expect(
      website
        .filter((t) => t.overdue)
        .map((t) => t.id)
        .sort(),
    ).toEqual([51, 52]);

    const alpha = A1_FIXTURES.getWorkloadByAssignee({ projectId: 1 }) as Rows;
    expect(alpha[0]).toMatchObject({ assignee: "Ivan Georgiev", open: 4 });
  });

  it("answers dependency, RSVP and calendar questions", () => {
    const deps = A1_FIXTURES.getTaskDependencies({ taskId: 42 }) as {
      blockedBy: Rows;
    };
    expect(deps.blockedBy.map((t) => t.id)).toEqual([41]);

    expect(A1_FIXTURES.listEventRsvps({ eventId: 9 })).toMatchObject({
      going: 124,
    });

    const week = A1_FIXTURES.getCalendarRange({
      from: "2026-09-28",
      to: "2026-10-04",
    }) as { tasks: Rows; events: Rows };
    expect(week.tasks).toHaveLength(6);
    expect(week.events.map((e) => e.id).sort()).toEqual([10, 11]);
  });

  it("builds a context pack in the user's language", () => {
    expect(a1ContextPack({ locale: "bg", scopedProjectId: 4 })).toMatchObject({
      locale: "bg",
      scopedProjectId: 4,
    });
    expect(a1ContextPack().projects).toHaveLength(WORKSPACE.projects.length);
  });
});

describe("specialist context packs", () => {
  it("gives A2 one project's tasks, people and workload", () => {
    const pack = a2ContextPack({ projectId: 2, locale: "bg" });
    expect(pack.project?.title).toBe("Website");
    expect(pack.existingTasks).toHaveLength(
      WORKSPACE.tasks.filter((t) => t.projectId === 2).length,
    );
    expect(pack.collaborators.map((c) => c.id).sort()).toEqual(
      ["eval-user", "u-ivan", "u-maria", "u-peter"].sort(),
    );
    const ivan = pack.assigneeWorkload?.find((w) => w.userId === "u-ivan");
    expect(ivan?.openInThisProject).toBe(
      WORKSPACE.tasks.filter(
        (t) =>
          t.projectId === 2 &&
          t.assigneeId === "u-ivan" &&
          t.status !== "completed",
      ).length,
    );
    expect(pack.locale).toBe("bg");
  });

  it("gives A2 the projects to choose from when none is known", () => {
    const pack = a2ContextPack({});
    expect(pack.project).toBeUndefined();
    expect(pack.availableProjects).toHaveLength(WORKSPACE.projects.length);
  });

  it("resolves a handed-off project name the way the product does", async () => {
    const resolve = (projectName: string) =>
      resolveA2Project({
        handoffContext: { projectName },
        loadProjects: evalProjects,
      });
    expect((await resolve("website")).projectId).toBe(2);
    expect((await resolve("Alpha")).projectId).toBe(1);
    const missing = await resolve("Mobile app");
    expect(missing.projectId).toBeUndefined();
    expect(missing.handoffContext).toMatchObject({ projectNameNotFound: true });
  });

  it("hides a locked note's content from A3", () => {
    const notes = a3ContextPack().notes;
    expect(notes).toHaveLength(WORKSPACE.notes.length);
    const locked = notes.filter((n) => n.isLocked);
    expect(locked.length).toBeGreaterThan(0);
    for (const n of locked) expect(n.unlockedContent).toBeUndefined();
  });

  it("gives A4 the events with regions from the schema's list", () => {
    const pack = a4ContextPack();
    expect(pack.events).toHaveLength(WORKSPACE.events.length);
    for (const e of pack.events) expect(["sofia", "varna"]).toContain(e.region);
  });

  it("gives A5 the organization with the user as an admin", () => {
    const [org] = a5ContextPack().organizations;
    expect(org?.members).toHaveLength(WORKSPACE.members.length);
    expect(org?.myRole).toBe("admin");
    expect(org?.myFlags.canManageRoles).toBe(true);
    const messages = a5DraftMessages(a5ContextPack(), {
      message: "Change Martin Ivanov's role to mentor in Design",
    });
    expect(messages[0]?.content).toContain("Martin Ivanov");
    expect(messages.at(-1)?.role).toBe("user");
  });

  it("gives A6 every project and the user's project rights", () => {
    const pack = a6ContextPack();
    expect(pack.projects).toHaveLength(WORKSPACE.projects.length);
    expect(pack.orgMemberships[0]).toMatchObject({
      canCreateProjects: true,
      canEditProjects: true,
    });
  });
});
