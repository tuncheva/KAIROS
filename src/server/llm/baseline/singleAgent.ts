/**
 * The baseline for the thesis evaluation: one agent with every tool.
 *
 * KAIROS answers through an orchestrator: A1 reads the workspace and hands a
 * write request to the specialist that owns it (A2–A6), which drafts the change.
 * The thesis hypothesis is that this picks the right tool more often than a
 * single agent that holds all the tools at once. This module is that single
 * agent, built so the comparison measures the architecture and nothing else:
 *
 * - **Same machinery.** The same tool loop, model client, budgets (8 model
 *   calls, 90 s), temperature and JSON parser with repair as A1.
 * - **Same reading.** The same 26 A1 tools, the same lookup, answering, scope,
 *   memory and language rules: the prompt is A1's, with only the two sections
 *   about handing off replaced (see {@link getSingleAgentSystemPrompt}).
 * - **Same writing contract.** Five draft tools, one per specialist. Each takes
 *   exactly the Zod schema that specialist's output is validated against, so
 *   "valid structured output" means the same thing in both architectures.
 * - **No delegation.** It decides the domain itself, by choosing a draft tool,
 *   and writes the draft itself, without a specialist's prompt or context pack.
 *
 * **It never writes.** A draft tool validates its arguments and records the
 * call; nothing reaches the database, and there is no confirm or apply path.
 * It is not wired into the product: only the evals import it, which
 * `tests/agents/baselineIsolation.test.ts` enforces.
 */

import "server-only";

import type { z, ZodTypeDef } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

import type { TRPCContext } from "~/server/api/trpc";
import type { A1ContextPack } from "~/server/llm/context/a1ContextBuilder";
import {
  parseAndValidate,
  type ParseError,
  type ParseResult,
} from "~/server/llm/core/jsonRepair";
import type { ToolDefinition } from "~/server/llm/core/modelClient";
import {
  runToolLoop,
  type LoopTool,
  type ToolLoopResult,
} from "~/server/llm/core/toolLoop";
import { a1WorkspaceConciergeProfile } from "~/server/llm/profiles/a1WorkspaceConcierge";
import { getA1SystemPrompt } from "~/server/llm/prompts/a1Prompts";
import { fixedReplyLanguage } from "~/server/llm/prompts/languageRules";
import { replyLanguageMessages } from "~/server/llm/prompts/replyLanguage";
import {
  A1OutputSchema,
  type A1Output,
} from "~/server/llm/schemas/a1WorkspaceConciergeSchemas";
import { TaskPlanModelOutputSchema } from "~/server/llm/schemas/a2TaskPlannerSchemas";
import { NotesVaultDraftSchema } from "~/server/llm/schemas/a3NotesVaultSchemas";
import { EventsPublisherDraftSchema } from "~/server/llm/schemas/a4EventsPublisherSchemas";
import { OrgAdminDraftSchema } from "~/server/llm/schemas/a5OrgAdminSchemas";
import { ProjectManagerDraftSchema } from "~/server/llm/schemas/a6ProjectManagerSchemas";
import { A1_READ_TOOLS } from "~/server/llm/tools/a1/readTools";
import { toolDefinitionsFor } from "~/server/llm/tools/a1/toolDefinitions";

// ---------------------------------------------------------------------------
// Draft tools
// ---------------------------------------------------------------------------

/** The domains a change can be drafted for — the same words the evals use. */
export type DraftDomain = "tasks" | "notes" | "events" | "org" | "projects";

export type DraftToolName =
  | "draftTaskPlan"
  | "draftNotesChange"
  | "draftEventChange"
  | "draftOrgChange"
  | "draftProjectChange";

interface DraftToolSpec {
  domain: DraftDomain;
  /** The specialist whose output schema this tool takes. */
  replaces: string;
  schema: z.ZodType<unknown, ZodTypeDef, unknown>;
  description: string;
}

export const DRAFT_TOOLS: Record<DraftToolName, DraftToolSpec> = {
  draftTaskPlan: {
    domain: "tasks",
    replaces: "task_planner",
    schema: TaskPlanModelOutputSchema,
    description:
      "Draft changes to tasks for the user to review: create tasks (set projectId on each when you know the project), update fields, change status, assign, delete, comment, add dependencies. Use it for 'add a task', 'break this down', 'mark it done', 'remind me to…'. Look up the ids of existing tasks first. Nothing is applied until the user confirms.",
  },
  draftNotesChange: {
    domain: "notes",
    replaces: "notes_vault",
    schema: NotesVaultDraftSchema,
    description:
      'Draft changes to the user\'s notes for review: create, update, delete, or generate a note from a prompt. agentId is always "notes_vault". A locked note cannot be read; set requiresUnlocked when updating one. Nothing is applied until the user confirms.',
  },
  draftEventChange: {
    domain: "events",
    replaces: "events_publisher",
    schema: EventsPublisherDraftSchema,
    description:
      'Draft changes to events for review: create, update or delete events, calendar entries, comments, RSVPs and likes. agentId is always "events_publisher". Times are ISO 8601. Nothing is applied until the user confirms.',
  },
  draftOrgChange: {
    domain: "org",
    replaces: "org_admin",
    schema: OrgAdminDraftSchema,
    description:
      "Draft changes to organization membership for review: role changes, permission changes, member removals, invites. Look up member ids with listOrgMembers first. Nothing is applied until the user confirms.",
  },
  draftProjectChange: {
    domain: "projects",
    replaces: "project_manager",
    schema: ProjectManagerDraftSchema,
    description:
      "Draft changes to projects themselves for review: create, rename or update, archive. Tasks inside a project go to draftTaskPlan instead. Nothing is applied until the user confirms.",
  },
};

export const DRAFT_TOOL_NAMES = Object.keys(DRAFT_TOOLS) as DraftToolName[];

export function isDraftTool(name: string): name is DraftToolName {
  return name in DRAFT_TOOLS;
}

/**
 * The tool definitions the model sees, generated from the Zod schemas.
 *
 * Generated rather than written by hand so the definition cannot drift from the
 * schema the arguments are validated against. `$refStrategy: "none"` inlines
 * every shared sub-schema: providers differ in how they treat `$ref`.
 */
export function draftToolDefinitions(): ToolDefinition[] {
  return DRAFT_TOOL_NAMES.map((name) => {
    const spec = DRAFT_TOOLS[name];
    const { $schema: _ignored, ...parameters } = zodToJsonSchema(spec.schema, {
      $refStrategy: "none",
      target: "openApi3",
    }) as Record<string, unknown>;
    return { name, description: spec.description, parameters };
  });
}

/** A draft the agent made in a turn. Validated; never applied. */
export interface DraftRecord {
  tool: DraftToolName;
  domain: DraftDomain;
  draft: unknown;
}

/**
 * Executors for the draft tools.
 *
 * The tool loop validates arguments against `inputSchema` before `execute`
 * runs, so an invalid draft is returned to the model as an error (and counted
 * as a failed call in `ToolLoopResult.toolCallsMade`) and never reaches here.
 */
export function draftToolRegistry(
  drafts: DraftRecord[],
): Record<string, LoopTool> {
  return Object.fromEntries(
    DRAFT_TOOL_NAMES.map((name) => {
      const spec = DRAFT_TOOLS[name];
      const tool: LoopTool = {
        name,
        inputSchema: spec.schema,
        execute: async (_ctx: TRPCContext, input: never) => {
          drafts.push({ tool: name, domain: spec.domain, draft: input });
          return {
            drafted: true,
            domain: spec.domain,
            note: "Draft saved for the user to review. It is not applied until they confirm. Do not call this tool again for the same change.",
          };
        },
      };
      return [name, tool];
    }),
  );
}

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

/** Where A1's prompt hands off; replaced from here up to `REMEMBERING`. */
const HANDOFF_HEADING = "## Handing off write operations";
const REMEMBERING_HEADING = "## Remembering";
/** A1's output contract; replaced from here to the end. */
const OUTPUT_HEADING = "## Output";

const SINGLE_AGENT_WRITES = `## Making changes
You can draft changes yourself with the draft tools. A draft is never applied by you: the user reviews it and confirms. Call a draft tool only when the user asks for something to be created, changed or deleted.

- Tasks ("create tasks", "add a task", "break this down", "mark it done", "assign it", "remind me") → \`draftTaskPlan\`. Set \`projectId\` on each created task whenever you can identify the project.
- Notes ("create a note", "sticky note", "organize my notes") → \`draftNotesChange\`.
- Events ("schedule a meeting", "create an event", "publish an event") → \`draftEventChange\`.
- Members, roles and permissions ("add someone to the org", "make them an admin") → \`draftOrgChange\`.
- Projects themselves ("create a project", "rename the project", "archive a project") → \`draftProjectChange\`. Tasks inside a project still go to \`draftTaskPlan\`.

**A request can touch more than one domain.** "Break this down and note the risks" is two drafts: call each draft tool it needs, at most once per domain.

When a draft must point at an existing record, look its id up with the read tools first; never invent an id. If a draft tool returns an error, correct the arguments and call it again. Write the texts inside a draft in the language the user used, and copy names exactly as typed. A request with details still missing is not a guess: draft what you can and list what you need in the draft's questions field. Clarify yourself only when you cannot tell which domain or which existing record is meant.

After drafting, reply with intent.type "answer" and a summary of what you drafted for the user to review.

## Continuing the conversation
- When the user's message answers a question you asked, it is that answer, not a new request. Combine it with the request it belongs to.
- Never ask for something the user already said in this conversation. Read it back from the history instead.

`;

const SINGLE_AGENT_OUTPUT = `## Output
Reply with a single JSON object and nothing else — no markdown fence, no commentary:
{
  "intent": { "type": "answer" | "clarify", "scope": { "projectId?": number } },
  "answer?": { "summary": "string", "details?": ["string"] },
  "clarify?": { "question": "string", "options?": ["string"] },
  "citations?": [{ "label": "string", "ref": "kind:id" }],
  "followUps?": ["string"]
}
Exactly one of "answer" or "clarify" is present, matching intent.type. Drafts are made with the draft tools, never written into this object. Every string value (summary, details, clarify, followUps) is in the reply language named at the end of this conversation.`;

/**
 * A1's system prompt with delegation taken out.
 *
 * Everything that is not about handing off — how to look things up, how to
 * answer, when to clarify, scope, memory, language, the workspace — is A1's,
 * byte for byte, so a difference in the evaluation comes from the architecture
 * and not from better or worse instructions. The handoff section and the
 * conversation-continuation section that depends on it become "Making
 * changes"; the output contract loses `handoffs`.
 */
export function getSingleAgentSystemPrompt(
  context: A1ContextPack,
  ...userText: Array<string | undefined | null>
): string {
  const a1 = getA1SystemPrompt(context, ...userText);
  const handoffAt = a1.indexOf(HANDOFF_HEADING);
  const rememberingAt = a1.indexOf(REMEMBERING_HEADING);
  const outputAt = a1.indexOf(OUTPUT_HEADING);
  if (handoffAt < 0 || rememberingAt < handoffAt || outputAt < rememberingAt) {
    // A1's prompt was restructured. Fail loudly rather than run a baseline
    // whose instructions silently differ from what the thesis describes.
    throw new Error(
      "A1's prompt no longer has the sections the single-agent baseline replaces.",
    );
  }
  return (
    a1.slice(0, handoffAt) +
    SINGLE_AGENT_WRITES +
    a1.slice(rememberingAt, outputAt) +
    SINGLE_AGENT_OUTPUT
  );
}

// ---------------------------------------------------------------------------
// One turn
// ---------------------------------------------------------------------------

export interface SingleAgentTurnInput {
  ctx: TRPCContext;
  userId: string;
  contextPack: A1ContextPack;
  message: string;
  conversationHistory?: Array<{ role: "user" | "assistant"; content: string }>;
  /** Read-tool implementations. The evals pass stubs over the sample workspace. */
  readRegistry?: Record<string, LoopTool>;
  signal?: AbortSignal;
}

export interface SingleAgentTurnOutcome {
  loop: ToolLoopResult;
  /** `null` when the loop ran out of budget before producing an answer. */
  parsed: ParseResult<A1Output> | ParseError | null;
  /** Drafts that passed validation, in the order they were made. */
  drafts: DraftRecord[];
}

/**
 * One turn of the single agent: the same message order as `runA1Turn`, every
 * tool in one loop, the final reply parsed with A1's schema.
 */
export async function runSingleAgentTurn(
  input: SingleAgentTurnInput,
): Promise<SingleAgentTurnOutcome> {
  const drafts: DraftRecord[] = [];
  const readRegistry = input.readRegistry ?? A1_READ_TOOLS;

  const loop = await runToolLoop({
    ctx: input.ctx,
    userId: input.userId,
    messages: [
      {
        role: "system",
        content: getSingleAgentSystemPrompt(input.contextPack, input.message),
      },
      ...(input.conversationHistory ?? []).map((m) => ({
        role: m.role,
        content: m.content,
      })),
      ...replyLanguageMessages({
        locale: input.contextPack.locale,
        fixed: fixedReplyLanguage(input.contextPack.agentSettings),
        message: input.message,
      }),
      { role: "user", content: input.message },
    ],
    tools: [
      ...toolDefinitionsFor(a1WorkspaceConciergeProfile.draftToolAllowlist),
      ...draftToolDefinitions(),
    ],
    registry: { ...readRegistry, ...draftToolRegistry(drafts) },
    temperature: 0.2,
    purpose: "baseline.single",
    signal: input.signal,
  });

  if (loop.exhausted) return { loop, parsed: null, drafts };

  const parsed = await parseAndValidate(loop.content, A1OutputSchema, {
    userId: input.userId,
    signal: input.signal,
  });
  return { loop, parsed, drafts };
}
