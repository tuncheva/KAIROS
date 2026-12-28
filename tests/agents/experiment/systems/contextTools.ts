/**
 * The single agent's five context tools (spec §2.2).
 *
 * In MAS each specialist starts with its context pack already in the prompt;
 * the single agent has one context and decides what to load. These tools return
 * exactly the pack the specialist would have received, from the same builders,
 * so both systems see the same data: for example the full content of unlocked
 * notes that A3 gets and no A1 tool returns — and a locked note stays without
 * content, by the same rule.
 */

import { z } from "zod";

import type { ToolDefinition } from "~/server/llm/core/modelClient";
import type { LoopTool } from "~/server/llm/core/toolLoop";
import { buildA2Context } from "~/server/llm/context/a2ContextBuilder";
import { buildA3Context } from "~/server/llm/context/a3ContextBuilder";
import { buildA4Context } from "~/server/llm/context/a4ContextBuilder";
import { buildA5Context } from "~/server/llm/context/a5ContextBuilder";
import { buildA6Context } from "~/server/llm/context/a6ContextBuilder";

import type { ContextToolName } from "../canonical";

const optionalId = z.number().int().positive().optional();

export const CONTEXT_LOOP_TOOLS: Record<ContextToolName, LoopTool> = {
  getTasksContext: {
    name: "getTasksContext",
    inputSchema: z.object({ projectId: optionalId }).strict(),
    execute: (ctx, input: never) => {
      const { projectId } = input as { projectId?: number };
      return buildA2Context({ ctx, scope: projectId ? { projectId } : undefined });
    },
  },
  getNotesContext: {
    name: "getNotesContext",
    inputSchema: z.object({}).strict(),
    execute: (ctx) => buildA3Context({ ctx }),
  },
  getEventsContext: {
    name: "getEventsContext",
    inputSchema: z.object({}).strict(),
    execute: (ctx) => buildA4Context({ ctx }),
  },
  getOrgContext: {
    name: "getOrgContext",
    inputSchema: z.object({ organizationId: optionalId }).strict(),
    execute: (ctx, input: never) => buildA5Context({ ctx, organizationId: (input as { organizationId?: number }).organizationId }),
  },
  getProjectsContext: {
    name: "getProjectsContext",
    inputSchema: z.object({ organizationId: optionalId }).strict(),
    execute: (ctx, input: never) => buildA6Context({ ctx, organizationId: (input as { organizationId?: number }).organizationId }),
  },
};

const idParam = (description: string) => ({
  type: "object",
  properties: { [description.split(":")[0]!]: { type: "integer", minimum: 1, description: description.split(":")[1]!.trim() } },
  required: [],
  additionalProperties: false,
});

const NO_PARAMS = { type: "object", properties: {}, required: [], additionalProperties: false };

export const CONTEXT_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "getTasksContext",
    description:
      "What the task planner works from. With projectId: that project, its tasks (id, title, description, status, priority, assignee id, due date), its collaborators with their user ids, and their current workload. Without: the projects you can plan in. Call before draftTaskPlan.",
    parameters: idParam("projectId: The project to plan in. Omit to list the projects you can plan in."),
  },
  {
    name: "getNotesContext",
    description:
      "What the notes agent works from: your notes with their ids, created date, share status, whether each is locked, and the full content of the unlocked ones (a locked note comes without content). Call before draftNotesPlan.",
    parameters: NO_PARAMS,
  },
  {
    name: "getEventsContext",
    description:
      "What the events agent works from: up to 30 events with their ids, title, description, date, region, whether RSVP is on, like and comment counts, whether you own them and who created them; and whether a personal calendar is connected. Call before draftEventsPlan.",
    parameters: NO_PARAMS,
  },
  {
    name: "getOrgContext",
    description:
      "What the organization agent works from: the organizations where you hold an administrative capability, with their members (user id, name, email, role, permission flags), the admin count, and your own role and flags. Call before draftOrgPlan.",
    parameters: idParam("organizationId: Limit to one organization."),
  },
  {
    name: "getProjectsContext",
    description:
      "What the project agent works from: the projects you can see (id, title, description, status, organization) and your organization memberships with the project flags you hold. Call before draftProjectPlan.",
    parameters: idParam("organizationId: Limit to one organization."),
  },
];
