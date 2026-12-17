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

import {
  A1_FIXTURES,
  a1ContextPack,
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
