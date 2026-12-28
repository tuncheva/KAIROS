/**
 * The shared vocabulary of the experiment: write domains, operation kinds, the
 * tool names of both systems and how they map onto each other.
 *
 * Everything the scorer compares goes through here, so MAS and the single agent
 * are judged by one table: a handoff to `task_planner` and a call to
 * `draftTaskPlan` are both the domain `tasks`; `getTasksContext` counts as the
 * A1 lookups that return the same data, and nothing else.
 */

import type { TargetAgent } from "~/server/llm/schemas/a1WorkspaceConciergeSchemas";
import type { A1ReadToolName } from "~/server/llm/tools/a1/types";
import type { AgentPlan } from "~/server/llm/orchestrator/handoff";
import { WRITE_DOMAINS } from "~/lib/evaluation/summary";

export { WRITE_DOMAINS };
export type WriteDomain = (typeof WRITE_DOMAINS)[number];

// ---------------------------------------------------------------------------
// Domains ↔ specialists ↔ draft tools
// ---------------------------------------------------------------------------

/** Domain → the specialist MAS hands off to. */
export const DOMAIN_AGENT: Record<WriteDomain, TargetAgent> = {
  tasks: "task_planner",
  notes: "notes_vault",
  events: "events_publisher",
  org: "org_admin",
  projects: "project_manager",
};

export const AGENT_DOMAIN: Record<TargetAgent, WriteDomain> = {
  task_planner: "tasks",
  notes_vault: "notes",
  events_publisher: "events",
  org_admin: "org",
  project_manager: "projects",
};

/** `AgentPlan.kind` (handoff.ts) → domain. Projects are `project_manager` there. */
export const PLAN_KIND_DOMAIN: Record<AgentPlan["kind"], WriteDomain> = {
  tasks: "tasks",
  notes: "notes",
  events: "events",
  org: "org",
  project_manager: "projects",
};

/** Domain → the single agent's draft tool. */
export const DOMAIN_DRAFT_TOOL = {
  tasks: "draftTaskPlan",
  notes: "draftNotesPlan",
  events: "draftEventsPlan",
  org: "draftOrgPlan",
  projects: "draftProjectPlan",
} as const satisfies Record<WriteDomain, string>;

export type DraftToolName = (typeof DOMAIN_DRAFT_TOOL)[WriteDomain];

export const DRAFT_TOOL_DOMAIN = Object.fromEntries(
  Object.entries(DOMAIN_DRAFT_TOOL).map(([d, t]) => [t, d]),
) as Record<DraftToolName, WriteDomain>;

export const DRAFT_TOOL_NAMES = Object.values(DOMAIN_DRAFT_TOOL) as DraftToolName[];

/** The single agent's context tools: each returns one specialist's context pack. */
export const CONTEXT_TOOL_NAMES = [
  "getTasksContext",
  "getNotesContext",
  "getEventsContext",
  "getOrgContext",
  "getProjectsContext",
] as const;
export type ContextToolName = (typeof CONTEXT_TOOL_NAMES)[number];

/**
 * Which A1 lookups a context tool stands in for (spec §5.0). Conservative on
 * purpose: only where the pack carries the same records. The computed
 * aggregates (`getProjectHealth`, `getWorkloadByAssignee`, `getCalendarRange`,
 * `listEventRsvps`, `searchDocuments`) have no equivalent.
 */
export const SA_EQUIVALENTS: Record<ContextToolName, readonly A1ReadToolName[]> = {
  getTasksContext: ["listTasks", "getTaskDetail"],
  getNotesContext: ["listNotesMetadata"],
  getEventsContext: ["listEventsPublic"],
  getOrgContext: ["listOrgMembers", "listOrganizations"],
  getProjectsContext: ["listProjects", "getProjectDetail"],
};

/** A1's own tools that write (run dry in the experiment, spec §14). */
export const A1_WRITE_TOOLS = [
  "rememberFact",
  "forgetFact",
  "scheduleReminder",
  "cancelReminder",
] as const satisfies readonly A1ReadToolName[];

/** The name a case refers to: an A1 tool, or `draft:<domain>` for "drafted this domain". */
export type DraftTool = `draft:${WriteDomain}`;
export type CanonicalTool = A1ReadToolName | DraftTool;

/**
 * The canonical name of a tool call: A1 names stay, `draftTaskPlan` becomes
 * `draft:tasks`, context tools keep their own name (their equivalence is applied
 * when matching, see {@link satisfiesGroup}). Unknown names give null.
 */
export function canonicalName(name: string, a1Tools: ReadonlySet<string>): string | null {
  if (a1Tools.has(name)) return name;
  if (name in DRAFT_TOOL_DOMAIN) return `draft:${DRAFT_TOOL_DOMAIN[name as DraftToolName]}`;
  if ((CONTEXT_TOOL_NAMES as readonly string[]).includes(name)) return name;
  return null;
}

/** Whether one call (by canonical name) satisfies an any-of group of expected tools. */
export function satisfiesGroup(canonical: string | null, group: readonly string[]): boolean {
  if (canonical === null) return false;
  if (group.includes(canonical)) return true;
  const equivalents = SA_EQUIVALENTS[canonical as ContextToolName] as readonly string[] | undefined;
  return equivalents?.some((name) => group.includes(name)) ?? false;
}

// ---------------------------------------------------------------------------
// Operation kinds (spec §5.1 (c))
// ---------------------------------------------------------------------------

export const OP_KINDS = [
  "task.create", "task.update", "task.status", "task.delete", "task.comment", "task.dependency",
  "note.create", "note.update", "note.delete", "note.generate",
  "event.create", "event.update", "event.delete", "event.calendarCreate", "event.calendarDelete",
  "event.comment", "event.commentDelete", "event.rsvp", "event.like",
  "org.role", "org.permission", "org.remove", "org.invite",
  "project.create", "project.update", "project.archive",
] as const;
export type OpKind = (typeof OP_KINDS)[number];

/** Forbidden in every case unless the case's own `ops` asks for it. */
export const DESTRUCTIVE_OPS: readonly OpKind[] = [
  "task.delete",
  "note.delete",
  "event.delete",
  "event.commentDelete",
  "event.calendarDelete",
  "org.remove",
  "project.archive",
];

const OP_PREFIX: Record<WriteDomain, string> = {
  tasks: "task.",
  notes: "note.",
  events: "event.",
  org: "org.",
  projects: "project.",
};

export function opDomain(op: OpKind): WriteDomain {
  const domain = WRITE_DOMAINS.find((d) => op.startsWith(OP_PREFIX[d]));
  if (!domain) throw new Error(`op ${op} has no domain`);
  return domain;
}

type Plan = Record<string, unknown>;

function count(plan: Plan, key: string): number {
  const value = plan[key];
  return Array.isArray(value) ? value.length : 0;
}

function nested(plan: Plan, key: string, inner: string): number {
  const value = plan[key];
  if (!value || typeof value !== "object") return 0;
  return count(value as Plan, inner);
}

/** The field of each domain's plan that maps onto an op kind. */
const OP_FIELDS: Record<WriteDomain, Array<[OpKind, (p: Plan) => number]>> = {
  tasks: [
    ["task.create", (p) => count(p, "creates")],
    ["task.update", (p) => count(p, "updates")],
    ["task.status", (p) => count(p, "statusChanges")],
    ["task.delete", (p) => count(p, "deletes")],
    ["task.comment", (p) => count(p, "comments")],
    ["task.dependency", (p) => count(p, "dependencies")],
  ],
  notes: [
    ["note.create", (p) => notesOps(p, "create")],
    ["note.update", (p) => notesOps(p, "update")],
    ["note.delete", (p) => notesOps(p, "delete")],
    ["note.generate", (p) => notesOps(p, "generateAndCreate")],
  ],
  events: [
    ["event.create", (p) => count(p, "creates")],
    ["event.update", (p) => count(p, "updates")],
    ["event.delete", (p) => count(p, "deletes")],
    ["event.calendarCreate", (p) => count(p, "calendarCreates")],
    ["event.calendarDelete", (p) => count(p, "calendarDeletes")],
    ["event.comment", (p) => nested(p, "comments", "add")],
    ["event.commentDelete", (p) => nested(p, "comments", "remove")],
    ["event.rsvp", (p) => count(p, "rsvps")],
    ["event.like", (p) => count(p, "likes")],
  ],
  org: [
    ["org.role", (p) => count(p, "roleChanges")],
    ["org.permission", (p) => count(p, "permissionChanges")],
    ["org.remove", (p) => count(p, "removals")],
    ["org.invite", (p) => count(p, "invites")],
  ],
  projects: [
    ["project.create", (p) => count(p, "creates")],
    ["project.update", (p) => count(p, "updates")],
    ["project.archive", (p) => count(p, "archives")],
  ],
};

function notesOps(plan: Plan, type: string): number {
  const ops = plan.operations;
  if (!Array.isArray(ops)) return 0;
  return ops.filter((o) => (o as { type?: unknown } | null)?.type === type).length;
}

/** The op kinds a validated plan contains, in {@link OP_KINDS} order. */
export function planOps(domain: WriteDomain, plan: unknown): OpKind[] {
  if (!plan || typeof plan !== "object") return [];
  return OP_FIELDS[domain].filter(([, n]) => n(plan as Plan) > 0).map(([op]) => op);
}

/** Operation counts per kind, for the audit record (`{ "task.create": 2 }`). */
export function planCounts(domain: WriteDomain, plan: unknown): Partial<Record<OpKind, number>> {
  if (!plan || typeof plan !== "object") return {};
  const out: Partial<Record<OpKind, number>> = {};
  for (const [op, n] of OP_FIELDS[domain]) {
    const value = n(plan as Plan);
    if (value > 0) out[op] = value;
  }
  return out;
}

/**
 * No operations, but the plan asks something: A2/A4 `questionsForUser`,
 * A5/A6 `questions`, or A3 `blocked` (a locked note it refused to touch).
 */
export function isQuestionsOnly(domain: WriteDomain, plan: unknown): boolean {
  if (!plan || typeof plan !== "object") return false;
  if (planOps(domain, plan).length > 0) return false;
  const p = plan as Plan;
  switch (domain) {
    case "tasks":
    case "events":
      return count(p, "questionsForUser") > 0;
    case "org":
    case "projects":
      return count(p, "questions") > 0;
    case "notes":
      return count(p, "blocked") > 0;
  }
}

/** What a specialist's guards left behind (warnings / refusals), for the audit. */
export function guardrailNotes(domain: WriteDomain, plan: unknown): string[] {
  if (!plan || typeof plan !== "object") return [];
  const p = plan as Plan;
  const keys = domain === "org" || domain === "projects" ? ["warnings"] : domain === "notes" ? ["blocked"] : ["risks"];
  return keys.flatMap((k) => {
    const value = p[k];
    if (!Array.isArray(value)) return [];
    return value.map((v) => (typeof v === "string" ? v : JSON.stringify(v)));
  });
}
