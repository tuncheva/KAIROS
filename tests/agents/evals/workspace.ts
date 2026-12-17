/**
 * The sample workspace, as the agents see it through their tools.
 *
 * `data/workspace.json` is the single source: one fictional organization with
 * projects, tasks, comments, notes, events and documents, written by the author.
 * Every live eval that measures routing and tool choice answers from here, so a
 * result depends on the model and the prompt, never on whatever a dev database
 * holds that day. The data card (`scripts/eval-data-card.ts`) describes the same
 * file for the thesis.
 *
 * The tool answers are computed from the data rather than written per tool: ask
 * for overdue tasks and you get the tasks whose due date is before `meta.now`,
 * search for a word and you get the records that contain it. A model that calls
 * the right tool therefore gets a usable answer and has no reason to call
 * another one, which is what the tool-selection metric needs.
 *
 * Shapes are plausible rather than identical to production: the evals score which
 * tools are called and with which arguments (validated by each tool's real Zod
 * schema in `stubA1Registry`), not the prose of the final answer.
 */

import type { TRPCContext } from "~/server/api/trpc";
import type { A1ContextPack } from "~/server/llm/context/a1ContextBuilder";
import type { LoopTool } from "~/server/llm/core/toolLoop";
import { a1WorkspaceConciergeProfile } from "~/server/llm/profiles/a1WorkspaceConcierge";
import { A1_READ_TOOLS } from "~/server/llm/tools/a1/readTools";
import type { A1ReadToolName } from "~/server/llm/tools/a1/types";

import data from "./data/workspace.json";

// ---------------------------------------------------------------------------
// The data
// ---------------------------------------------------------------------------

export interface WorkspaceTask {
  id: number;
  projectId: number;
  title: string;
  status: "pending" | "in_progress" | "completed" | "blocked";
  priority: "low" | "medium" | "high" | "urgent";
  assigneeId: string | null;
  dueDate: string | null;
  blockedBy: number[];
}

export interface WorkspaceData {
  meta: { description: string; now: string; timezone: string };
  user: { id: string; name: string; email: string; locale: string };
  organization: { id: number; name: string };
  members: Array<{ userId: string; name: string; email: string; role: string }>;
  projects: Array<{
    id: number;
    title: string;
    description: string;
    status: string;
    collaborators: Array<{ userId: string; canEdit: boolean }>;
  }>;
  tasks: WorkspaceTask[];
  taskComments: Array<{
    taskId: number;
    authorId: string;
    body: string;
    createdAt: string;
  }>;
  taskActivity: Array<{
    taskId: number;
    at: string;
    byId: string;
    change: string;
  }>;
  notes: Array<{
    id: number;
    title: string;
    content: string;
    notebook: string;
    locked: boolean;
    updatedAt: string;
  }>;
  events: Array<{
    id: number;
    title: string;
    description: string;
    startsAt: string;
    region: string;
    public: boolean;
    rsvps: { going: number; maybe: number; notGoing: number };
  }>;
  notifications: Array<{
    id: number;
    kind: string;
    text: string;
    createdAt: string;
    read: boolean;
  }>;
  documents: Array<{
    id: number;
    filename: string;
    projectId: number;
    language: string;
    chunks: Array<{ page: number; text: string }>;
  }>;
}

export const WORKSPACE = data as WorkspaceData;

/** A Monday, fixed, so "this week" means the same thing on every run. */
export const EVAL_NOW = WORKSPACE.meta.now;
export const EVAL_USER_ID = WORKSPACE.user.id;
const TODAY = EVAL_NOW.slice(0, 10);

export const FAKE_CTX = {
  session: { user: { id: EVAL_USER_ID } },
  db: {},
} as unknown as TRPCContext;

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

function memberName(userId: string | null): string | null {
  if (userId === null) return null;
  return WORKSPACE.members.find((m) => m.userId === userId)?.name ?? null;
}

function projectTitle(projectId: number): string {
  return (
    WORKSPACE.projects.find((p) => p.id === projectId)?.title ??
    `project ${String(projectId)}`
  );
}

function isOpen(task: WorkspaceTask): boolean {
  return task.status !== "completed";
}

function isOverdue(task: WorkspaceTask): boolean {
  return isOpen(task) && task.dueDate !== null && task.dueDate < TODAY;
}

function taskView(task: WorkspaceTask) {
  return {
    id: task.id,
    projectId: task.projectId,
    project: projectTitle(task.projectId),
    title: task.title,
    status: task.status,
    priority: task.priority,
    assignee: memberName(task.assigneeId),
    dueDate: task.dueDate,
    overdue: isOverdue(task),
  };
}

function num(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (
    typeof value === "string" &&
    value.trim() !== "" &&
    !Number.isNaN(Number(value))
  )
    return Number(value);
  return undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The project a tool was asked about, or the first one when the id is missing or unknown. */
function projectFor(input: Record<string, unknown>) {
  const id = num(input.projectId);
  return WORKSPACE.projects.find((p) => p.id === id) ?? WORKSPACE.projects[0]!;
}

function health(projectId: number) {
  const tasks = WORKSPACE.tasks.filter((t) => t.projectId === projectId);
  const done = tasks.filter((t) => t.status === "completed").length;
  const blocked = tasks.filter((t) => t.status === "blocked");
  return {
    projectId,
    title: projectTitle(projectId),
    tasks: tasks.length,
    completionRate: tasks.length
      ? Math.round((done / tasks.length) * 100) / 100
      : 0,
    overdue: tasks.filter(isOverdue).length,
    blocked: blocked.length,
    risks: blocked.map((t) => `“${t.title}” is blocked`),
  };
}

// ---------------------------------------------------------------------------
// Keyword search
// ---------------------------------------------------------------------------

/**
 * Words of a query, lower-cased, at least three letters long.
 *
 * Matching uses a prefix of each word so that inflected forms still meet —
 * Bulgarian "договора" finds "договор", English "renewal" finds "renews". Crude
 * on purpose: production full-text search is crude in the same direction, and
 * the eval should not reward a model for a query only a semantic index answers.
 */
function terms(query: string): string[] {
  return (query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((w) => w.length >= 3)
    .map((w) => w.slice(0, Math.max(4, w.length - 2)));
}

function score(text: string, queryTerms: string[]): number {
  const hay = text.toLowerCase();
  return queryTerms.filter((t) => hay.includes(t)).length;
}

function snippet(text: string, max = 160): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function searchWorkspace(input: Record<string, unknown>) {
  const queryTerms = terms(str(input.query) ?? "");
  const kinds = Array.isArray(input.kinds) ? (input.kinds as string[]) : null;
  const limit = num(input.limit) ?? 10;
  const want = (kind: string) => kinds === null || kinds.includes(kind);

  const hits: Array<{
    kind: string;
    id: number;
    title: string;
    snippet: string;
    score: number;
    taskId?: number;
  }> = [];
  if (want("task")) {
    for (const t of WORKSPACE.tasks) {
      const s = score(`${t.title} ${projectTitle(t.projectId)}`, queryTerms);
      if (s > 0)
        hits.push({
          kind: "task",
          id: t.id,
          title: t.title,
          snippet: `Task in ${projectTitle(t.projectId)}`,
          score: s,
        });
    }
  }
  if (want("project")) {
    for (const p of WORKSPACE.projects) {
      const s = score(`${p.title} ${p.description}`, queryTerms);
      if (s > 0)
        hits.push({
          kind: "project",
          id: p.id,
          title: p.title,
          snippet: snippet(p.description),
          score: s,
        });
    }
  }
  if (want("note")) {
    // Locked notes never appear, as in production.
    for (const n of WORKSPACE.notes.filter((x) => !x.locked)) {
      const s = score(`${n.title} ${n.content}`, queryTerms);
      if (s > 0)
        hits.push({
          kind: "note",
          id: n.id,
          title: n.title,
          snippet: snippet(n.content),
          score: s,
        });
    }
  }
  if (want("event")) {
    for (const e of WORKSPACE.events) {
      const s = score(`${e.title} ${e.description}`, queryTerms);
      if (s > 0)
        hits.push({
          kind: "event",
          id: e.id,
          title: e.title,
          snippet: snippet(e.description),
          score: s,
        });
    }
  }
  if (want("comment")) {
    WORKSPACE.taskComments.forEach((c, i) => {
      const s = score(c.body, queryTerms);
      if (s > 0) {
        hits.push({
          kind: "comment",
          id: i + 1,
          taskId: c.taskId,
          title: `Comment on task ${String(c.taskId)}`,
          snippet: snippet(c.body),
          score: s,
        });
      }
    });
  }
  return hits
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ score: _score, ...hit }) => hit);
}

function searchDocuments(input: Record<string, unknown>) {
  const queryTerms = terms(str(input.query) ?? "");
  const limit = Math.min(num(input.limit) ?? 5, 10);
  return WORKSPACE.documents
    .flatMap((d) =>
      d.chunks.map((c) => ({
        documentId: d.id,
        filename: d.filename,
        page: c.page,
        passage: c.text,
        score: score(`${d.filename} ${c.text}`, queryTerms),
      })),
    )
    .filter((p) => p.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ score: _score, ...passage }) => passage);
}

// ---------------------------------------------------------------------------
// Tool answers
// ---------------------------------------------------------------------------

type Fixture = (input: Record<string, unknown>) => unknown;

/** What each A1 tool returns over the sample workspace. */
export const A1_FIXTURES: Record<A1ReadToolName, Fixture> = {
  getSessionContext: () => ({
    userId: EVAL_USER_ID,
    email: WORKSPACE.user.email,
    name: WORKSPACE.user.name,
    activeOrganizationId: WORKSPACE.organization.id,
  }),
  listOrganizations: () => [
    {
      id: WORKSPACE.organization.id,
      name: WORKSPACE.organization.name,
      role: "admin",
      memberCount: WORKSPACE.members.length,
    },
  ],
  listOrgMembers: () =>
    WORKSPACE.members.map(({ userId, name, role }) => ({ userId, name, role })),
  listProjects: (i) =>
    WORKSPACE.projects
      .slice(0, num(i.limit) ?? 50)
      .map(({ id, title, status }) => ({ id, title, status })),
  getProjectDetail: (i) => {
    const p = projectFor(i);
    return {
      ...health(p.id),
      id: p.id,
      description: p.description,
      status: p.status,
      collaborators: p.collaborators.map((c) => memberName(c.userId)),
    };
  },
  getProjectHealth: (i) => health(projectFor(i).id),
  listProjectCollaborators: (i) =>
    projectFor(i).collaborators.map((c) => ({
      userId: c.userId,
      name: memberName(c.userId),
      canEdit: c.canEdit,
    })),
  listTasks: (i) => {
    const projectId = num(i.projectId);
    const status = str(i.status);
    return WORKSPACE.tasks
      .filter((t) => projectId === undefined || t.projectId === projectId)
      .filter((t) => status === undefined || t.status === status)
      .slice(0, num(i.limit) ?? 50)
      .map(taskView);
  },
  getTaskDetail: (i) => {
    const t = WORKSPACE.tasks.find((x) => x.id === num(i.taskId));
    return t
      ? { ...taskView(t), blockedBy: t.blockedBy }
      : { error: "Task not found" };
  },
  listTaskComments: (i) =>
    WORKSPACE.taskComments
      .filter((c) => c.taskId === num(i.taskId))
      .map((c) => ({
        author: memberName(c.authorId),
        body: c.body,
        createdAt: c.createdAt,
      })),
  getTaskActivity: (i) =>
    WORKSPACE.taskActivity
      .filter((a) => a.taskId === num(i.taskId))
      .map((a) => ({ at: a.at, by: memberName(a.byId), change: a.change })),
  getTaskDependencies: (i) => {
    const t = WORKSPACE.tasks.find((x) => x.id === num(i.taskId));
    if (!t) return { error: "Task not found" };
    return {
      blockedBy: WORKSPACE.tasks
        .filter((x) => t.blockedBy.includes(x.id))
        .map(taskView),
      blocks: WORKSPACE.tasks
        .filter((x) => x.blockedBy.includes(t.id))
        .map(taskView),
    };
  },
  listMyWork: (i) => {
    const horizon = addDays(TODAY, num(i.withinDays) ?? 7);
    return WORKSPACE.tasks
      .filter((t) => t.assigneeId === EVAL_USER_ID && isOpen(t))
      .filter((t) => t.dueDate === null || t.dueDate <= horizon)
      .map(taskView);
  },
  getWorkloadByAssignee: (i) => {
    const projectId = num(i.projectId);
    const open = WORKSPACE.tasks.filter(
      (t) =>
        isOpen(t) && (projectId === undefined || t.projectId === projectId),
    );
    const byPerson = new Map<
      string,
      { assignee: string; open: number; overdue: number }
    >();
    for (const t of open) {
      const name = memberName(t.assigneeId) ?? "Unassigned";
      const row = byPerson.get(name) ?? { assignee: name, open: 0, overdue: 0 };
      row.open += 1;
      if (isOverdue(t)) row.overdue += 1;
      byPerson.set(name, row);
    }
    return [...byPerson.values()].sort((a, b) => b.open - a.open);
  },
  getCalendarRange: (i) => {
    const from = (str(i.from) ?? TODAY).slice(0, 10);
    const to = (str(i.to) ?? addDays(TODAY, 7)).slice(0, 10);
    const inRange = (d: string | null) =>
      d !== null && d.slice(0, 10) >= from && d.slice(0, 10) <= to;
    return {
      tasks: WORKSPACE.tasks
        .filter((t) => isOpen(t) && inRange(t.dueDate))
        .map(taskView),
      events: WORKSPACE.events
        .filter((e) => inRange(e.startsAt))
        .map(({ id, title, startsAt, region }) => ({
          id,
          title,
          startsAt,
          region,
        })),
    };
  },
  listNotifications: (i) =>
    WORKSPACE.notifications.slice(0, num(i.limit) ?? 20),
  listEventsPublic: (i) =>
    WORKSPACE.events
      .filter((e) => e.startsAt >= EVAL_NOW)
      .slice(0, num(i.limit) ?? 20)
      .map(({ id, title, startsAt, region, public: isPublic }) => ({
        id,
        title,
        startsAt,
        region,
        public: isPublic,
      })),
  listEventRsvps: (i) => {
    const e = WORKSPACE.events.find((x) => x.id === num(i.eventId));
    return e
      ? { eventId: e.id, title: e.title, ...e.rsvps }
      : { error: "Event not found" };
  },
  listNotesMetadata: (i) =>
    WORKSPACE.notes
      .slice(0, num(i.limit) ?? 50)
      .map(({ id, title, notebook, locked, updatedAt }) => ({
        id,
        title,
        notebook,
        locked,
        updatedAt,
      })),
  searchWorkspace,
  searchDocuments,
  rememberFact: (i) => ({ stored: true, key: str(i.key) ?? "fact" }),
  forgetFact: () => ({ removed: true }),
  listReminders: () => [],
  scheduleReminder: (i) => ({
    reminderId: 1,
    fireAt: str(i.fireAt) ?? `${addDays(TODAY, 4)}T09:00:00Z`,
  }),
  cancelReminder: () => ({ cancelled: true }),
};

// ---------------------------------------------------------------------------
// What a run needs
// ---------------------------------------------------------------------------

/**
 * A1's tools over the sample workspace, with the real input schemas.
 *
 * The arguments are still validated by each tool's own Zod schema, so a model
 * that calls the right tool with the wrong arguments is scored as it would be
 * in production: the call fails and the model has to recover. Every call is
 * appended to `calls`, in order.
 */
export function stubA1Registry(calls: string[]): Record<string, LoopTool> {
  const registry: Record<string, LoopTool> = {};
  for (const name of a1WorkspaceConciergeProfile.draftToolAllowlist) {
    registry[name] = {
      name,
      inputSchema: A1_READ_TOOLS[name].inputSchema,
      execute: async (_ctx, input: never) => {
        calls.push(name);
        return A1_FIXTURES[name](input as Record<string, unknown>);
      },
    };
  }
  return registry;
}

/** A1's context pack for the sample workspace. */
export function a1ContextPack(
  options: {
    scopedProjectId?: number;
    locale?: A1ContextPack["locale"];
  } = {},
): A1ContextPack {
  return {
    session: {
      userId: EVAL_USER_ID,
      email: WORKSPACE.user.email,
      name: WORKSPACE.user.name,
      activeOrganizationId: WORKSPACE.organization.id,
    },
    projects: WORKSPACE.projects.map(({ id, title, status }) => ({
      id,
      title,
      status,
    })),
    scopedProjectId: options.scopedProjectId ?? null,
    locale: options.locale ?? "en",
    memory: [],
    now: EVAL_NOW,
  };
}
