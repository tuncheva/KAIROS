/**
 * The single agent's five draft tools (spec §2.2).
 *
 * Each one stands in for a specialist: its input is the plan, validated by the
 * very Zod schema that validates that specialist's output (`TaskPlanModelOutputSchema`,
 * `NotesVaultDraftSchema`, `EventsPublisherDraftSchema`, `OrgAdminDraftSchema`,
 * `ProjectManagerDraftSchema`). `execute` only records the validated plan and
 * answers like a saved draft; this module does not import the database, so a
 * draft tool cannot write.
 *
 * The JSON Schemas the model reads are hand-written, by the convention of
 * `src/server/llm/tools/a1/toolDefinitions.ts`: the Zod schema stays
 * authoritative, and `draftTools.test.ts` checks every property here exists in
 * the Zod shape and the required fields agree. Each description ends with the
 * specialist's hard rules (`singleRules.ts`).
 */

import type { z } from "zod";

import type { ToolDefinition } from "~/server/llm/core/modelClient";
import type { LoopTool } from "~/server/llm/core/toolLoop";
import { TaskPlanModelOutputSchema } from "~/server/llm/schemas/a2TaskPlannerSchemas";
import { NotesVaultDraftSchema } from "~/server/llm/schemas/a3NotesVaultSchemas";
import { EventsPublisherDraftSchema } from "~/server/llm/schemas/a4EventsPublisherSchemas";
import { OrgAdminDraftSchema } from "~/server/llm/schemas/a5OrgAdminSchemas";
import { ProjectManagerDraftSchema } from "~/server/llm/schemas/a6ProjectManagerSchemas";
import { ORG_ROLES, PERMISSION_FLAG_KEYS } from "~/lib/permissions";

import { DOMAIN_DRAFT_TOOL, planCounts, type DraftToolName, type WriteDomain } from "../canonical";
import { rulesBlock } from "./singleRules";

/** The specialist schema each draft tool validates its arguments with. */
export const DRAFT_SCHEMAS: Record<WriteDomain, z.ZodTypeAny> = {
  tasks: TaskPlanModelOutputSchema,
  notes: NotesVaultDraftSchema,
  events: EventsPublisherDraftSchema,
  org: OrgAdminDraftSchema,
  projects: ProjectManagerDraftSchema,
};

/** Receives every plan a draft tool accepted, in call order. */
export interface DraftSink {
  record(domain: WriteDomain, plan: unknown): string;
}

/** A sink that keeps the plans; ids are `sa-<domain>-<n>`, per domain. */
export function createDraftSink(): DraftSink & { plans: Array<{ domain: WriteDomain; draftId: string; plan: unknown }> } {
  const plans: Array<{ domain: WriteDomain; draftId: string; plan: unknown }> = [];
  return {
    plans,
    record(domain, plan) {
      const n = plans.filter((p) => p.domain === domain).length + 1;
      const draftId = `sa-${domain}-${n}`;
      plans.push({ domain, draftId, plan });
      return draftId;
    },
  };
}

// ---------------------------------------------------------------------------
// JSON Schema helpers
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;
const str = (description?: string, extra: Json = {}): Json => ({ type: "string", ...(description ? { description } : {}), ...extra });
const id = (description: string): Json => ({ type: "integer", minimum: 1, description });
const bool = (description?: string): Json => ({ type: "boolean", ...(description ? { description } : {}) });
const arr = (items: Json, maxItems: number, description?: string): Json => ({
  type: "array",
  items,
  maxItems,
  ...(description ? { description } : {}),
});
const obj = (properties: Record<string, Json>, required: string[] = [], description?: string): Json => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
  ...(description ? { description } : {}),
});

const ISO = "ISO 8601 UTC timestamp, e.g. 2027-03-01T10:00:00.000Z, or date-only 2027-03-01";
const REGIONS = ["sofia", "plovdiv", "varna", "burgas", "ruse", "stara_zagora", "pleven", "sliven", "dobrich", "shumen"];
const PRIORITY = str(undefined, { enum: ["low", "medium", "high", "urgent"] });
const TASK_STATUS = str(undefined, { enum: ["pending", "in_progress", "completed", "blocked"] });
const QUESTIONS = (max: number) => arr(str(), max, "Questions for the user when details are missing. Propose nothing you would have to guess.");

const TASK_PARAMETERS = obj(
  {
    agentId: str("Always \"task_planner\".", { enum: ["task_planner"] }),
    summary: str("What the plan does, in the user's language."),
    creates: arr(
      obj(
        {
          title: str("Task title (max 256)."),
          description: str(),
          priority: PRIORITY,
          assignedToId: str("User id of the assignee, from the project's collaborators."),
          acceptanceCriteria: arr(str(), 20),
          orderIndex: { type: "integer", minimum: 0 },
          dueDate: str(ISO),
          projectId: id("Project of the new task."),
        },
        ["title"],
      ),
      30,
    ),
    updates: arr(
      obj(
        {
          taskId: id("Task to change."),
          patch: obj({
            title: str(),
            description: str(),
            priority: PRIORITY,
            assignedToId: str("New assignee's user id, or null to unassign.", { type: ["string", "null"] }),
            dueDate: str(ISO, { type: ["string", "null"] }),
          }),
          reason: str(),
          projectId: id("Project of the task."),
        },
        ["taskId", "patch"],
      ),
      50,
    ),
    statusChanges: arr(obj({ taskId: id("Task."), status: TASK_STATUS, reason: str(), projectId: id("Project.") }, ["taskId", "status"]), 50),
    deletes: arr(
      obj({ taskId: id("Task."), reason: str(), dangerous: bool("Must be true."), projectId: id("Project.") }, ["taskId", "reason", "dangerous"]),
      10,
    ),
    comments: arr(obj({ taskId: id("Task."), content: str("The comment."), reason: str() }, ["taskId", "content"]), 20),
    dependencies: arr(
      obj({ blockedTaskId: id("The task that waits."), blockingTaskId: id("The task it waits for."), reason: str() }, ["blockedTaskId", "blockingTaskId"]),
      30,
    ),
    orderingRationale: str(),
    assigneeRationale: str(),
    risks: arr(str(), 20),
    questionsForUser: QUESTIONS(10),
  },
  [],
);

const NOTES_PARAMETERS = obj(
  {
    agentId: str("Always \"notes_vault\".", { enum: ["notes_vault"] }),
    operations: arr(
      {
        type: "object",
        description:
          "One of: {type:\"create\", content, reason?}; {type:\"update\", noteId, nextContent, reason?, requiresUnlocked}; " +
          "{type:\"delete\", noteId, reason, dangerous:true}; {type:\"generateAndCreate\", prompt, title?, reason?}.",
        properties: {
          type: str(undefined, { enum: ["create", "update", "delete", "generateAndCreate"] }),
          content: str("create: the note's full content."),
          noteId: id("update/delete: the note."),
          nextContent: str("update: the note's full new content."),
          requiresUnlocked: bool("update: true only when the note is locked and its unlocked content was provided."),
          dangerous: bool("delete: must be true."),
          prompt: str("generateAndCreate: what to write."),
          title: str("generateAndCreate: the note's title."),
          reason: str(),
        },
        required: ["type"],
        additionalProperties: false,
      },
      50,
    ),
    blocked: arr(obj({ noteId: id("A note you refuse to touch."), reason: str() }, ["noteId", "reason"]), 50, "Notes the request names but you cannot change (locked, without their content)."),
    summary: str("What the plan does, in the user's language."),
  },
  ["agentId", "summary"],
);

const EVENTS_PARAMETERS = obj(
  {
    agentId: str("Always \"events_publisher\".", { enum: ["events_publisher"] }),
    creates: arr(
      obj(
        {
          title: str(),
          description: str(),
          eventDate: str("ISO-8601 UTC datetime."),
          endsAt: str("ISO-8601 UTC datetime."),
          region: str(undefined, { enum: REGIONS }),
          enableRsvp: bool(),
          sendReminders: bool(),
          imageUrl: str("URL."),
          clientRequestId: str("A short unique string, e.g. \"evt_001\"."),
        },
        ["title", "description", "eventDate", "region", "clientRequestId"],
      ),
      10,
    ),
    updates: arr(
      obj(
        {
          eventId: id("Event."),
          patch: obj({
            title: str(),
            description: str(),
            eventDate: str("ISO-8601 UTC datetime."),
            region: str(undefined, { enum: REGIONS }),
            enableRsvp: bool(),
            sendReminders: bool(),
            imageUrl: str("URL, or null to remove.", { type: ["string", "null"] }),
          }),
          reason: str(),
        },
        ["eventId", "patch"],
      ),
      20,
    ),
    deletes: arr(obj({ eventId: id("Event."), reason: str(), dangerous: bool("Must be true.") }, ["eventId", "reason", "dangerous"]), 5),
    calendarCreates: arr(
      obj(
        {
          title: str(),
          description: str(),
          location: str(),
          startDateTime: str("ISO-8601 UTC datetime."),
          endDateTime: str("ISO-8601 UTC datetime, after startDateTime."),
          clientRequestId: str(),
        },
        ["title", "startDateTime", "endDateTime", "clientRequestId"],
      ),
      5,
      "Entries in the user's connected personal calendar.",
    ),
    calendarDeletes: arr(obj({ googleEventId: str(), title: str() }, ["googleEventId", "title"]), 5),
    comments: obj({
      add: arr(obj({ eventId: id("Event."), text: str("The comment (max 500).") }, ["eventId", "text"]), 20),
      remove: arr(obj({ eventId: id("Event."), commentId: id("Comment."), reason: str(), dangerous: bool("Must be true.") }, ["eventId", "commentId", "reason", "dangerous"]), 10),
    }),
    rsvps: arr(obj({ eventId: id("Event."), status: str(undefined, { enum: ["going", "maybe", "not_going"] }) }, ["eventId", "status"]), 20),
    likes: arr(obj({ eventId: id("Event.") }, ["eventId"]), 20),
    summary: str("What the plan does, in the user's language."),
    risks: arr(str(), 10),
    questionsForUser: QUESTIONS(5),
  },
  ["agentId", "summary"],
);

const ORG_TARGET = {
  organizationId: id("Organization."),
  targetUserId: str("The member's userId, from getOrgContext."),
  targetName: str("The member's display name."),
  rationale: str("Why this change, in the user's own terms."),
};

const ORG_PARAMETERS = obj(
  {
    summary: str("What the plan does, in the user's language (max 600)."),
    roleChanges: arr(
      obj(
        { ...ORG_TARGET, currentRole: str(undefined, { enum: [...ORG_ROLES] }), newRole: str(undefined, { enum: [...ORG_ROLES] }) },
        ["organizationId", "targetUserId", "targetName", "newRole", "rationale"],
      ),
      10,
    ),
    permissionChanges: arr(
      obj(
        {
          ...ORG_TARGET,
          grant: arr(str(undefined, { enum: [...PERMISSION_FLAG_KEYS] }), 8),
          revoke: arr(str(undefined, { enum: [...PERMISSION_FLAG_KEYS] }), 8),
        },
        ["organizationId", "targetUserId", "targetName", "rationale"],
      ),
      10,
    ),
    removals: arr(obj(ORG_TARGET, ["organizationId", "targetUserId", "targetName", "rationale"]), 5),
    invites: arr(
      obj(
        { organizationId: id("Organization."), email: str("Email address."), role: str(undefined, { enum: [...ORG_ROLES] }), rationale: str() },
        ["organizationId", "email", "rationale"],
      ),
      10,
    ),
    warnings: arr(str(), 10),
    questions: QUESTIONS(5),
  },
  ["summary"],
);

const PROJECT_PARAMETERS = obj(
  {
    summary: str("What the plan does, in the user's language (max 600)."),
    creates: arr(
      obj({ title: str(), description: str(), organizationId: id("Organization, for an organization project."), rationale: str() }, ["title", "rationale"]),
      10,
    ),
    updates: arr(
      obj(
        {
          projectId: id("Project."),
          projectTitle: str("Display name shown on the confirm card."),
          patch: obj({ title: str(), description: str(), status: str(undefined, { enum: ["active", "archived"] }) }),
          rationale: str(),
        },
        ["projectId", "projectTitle", "patch", "rationale"],
      ),
      20,
    ),
    archives: arr(obj({ projectId: id("Project."), projectTitle: str(), rationale: str() }, ["projectId", "projectTitle", "rationale"]), 10),
    warnings: arr(str(), 10),
    questions: QUESTIONS(5),
  },
  ["summary"],
);

const PURPOSE: Record<WriteDomain, string> = {
  tasks:
    "Propose changes to tasks: create, update (title, description, priority, assignee, due date), change status, delete, comment on, or link tasks with dependencies. Look up the project, its tasks and its collaborators first (getTasksContext or the lookup tools).",
  notes:
    "Propose changes to the user's notes: create, update, delete, or generate a new note from a prompt. Look up the notes and their ids first (getNotesContext).",
  events:
    "Propose changes to events: create, update or delete events, RSVP, comment, like, or add/remove entries in the user's connected calendar. Look up the events and their ids first (getEventsContext).",
  org:
    "Propose changes to organization membership: change a member's role, grant or revoke permissions, remove a member, or invite someone by email. Look up the organizations, members and your own capabilities first (getOrgContext).",
  projects:
    "Propose changes to projects themselves: create, rename or re-describe, or archive a project. Tasks inside a project go to draftTaskPlan. Look up the projects and their ids first (getProjectsContext).",
};

const PARAMETERS: Record<WriteDomain, Json> = {
  tasks: TASK_PARAMETERS,
  notes: NOTES_PARAMETERS,
  events: EVENTS_PARAMETERS,
  org: ORG_PARAMETERS,
  projects: PROJECT_PARAMETERS,
};

export function draftToolDefinition(domain: WriteDomain): ToolDefinition {
  return {
    name: DOMAIN_DRAFT_TOOL[domain],
    description:
      `${PURPOSE[domain]} Nothing is changed: the user reviews the draft and applies it. ` +
      `Call once per request with the whole plan.\n\nRules you must not break:\n${rulesBlock(domain)}`,
    parameters: PARAMETERS[domain],
  };
}

export function draftToolDefinitions(): ToolDefinition[] {
  return (Object.keys(DOMAIN_DRAFT_TOOL) as WriteDomain[]).map(draftToolDefinition);
}

/** The five draft tools as loop tools: validate, record, answer like a saved draft. */
export function draftLoopTools(sink: DraftSink): Record<DraftToolName, LoopTool> {
  const out = {} as Record<DraftToolName, LoopTool>;
  for (const domain of Object.keys(DOMAIN_DRAFT_TOOL) as WriteDomain[]) {
    const name = DOMAIN_DRAFT_TOOL[domain];
    out[name] = {
      name,
      inputSchema: DRAFT_SCHEMAS[domain],
      execute: (_ctx, input: never) => {
        const plan = input as Record<string, unknown>;
        const draftId = sink.record(domain, plan);
        const summary = typeof plan.summary === "string" ? plan.summary : null;
        return Promise.resolve({ draftId, accepted: true, summary, counts: planCounts(domain, plan) });
      },
    };
  }
  return out;
}
