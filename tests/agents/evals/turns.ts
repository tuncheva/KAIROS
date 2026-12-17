/**
 * One turn of one case, in either mode, over the sample workspace.
 *
 * - **multi** runs the product's path: `runA1Turn` with A1's read tools stubbed
 *   over `workspace.json`, then, for a handoff, each target specialist with the
 *   messages the product builds (`a2DraftMessages` … `a6DraftMessages`) over a
 *   context pack built from the same data, all concurrently, as `handoff.ts`
 *   runs them. Nothing is stored or applied.
 * - **single** runs the baseline (`runSingleAgentTurn`): one model, one loop,
 *   the same read tools and a draft tool per domain.
 *
 * Both return a {@link TurnObservation} for `scoring.ts`, plus what the report
 * needs to explain a failure. Model calls and tokens are counted by `meter.ts`.
 */

import type { z, ZodTypeDef } from "zod";

import { runSingleAgentTurn } from "~/server/llm/baseline/singleAgent";
import { completeJson } from "~/server/llm/core/jsonRepair";
import type { ChatMessage } from "~/server/llm/core/modelClient";
import { runA1Turn } from "~/server/llm/orchestrator/a1Concierge";
import {
  a2DraftMessages,
  resolveA2Project,
} from "~/server/llm/orchestrator/a2TaskPlanner";
import { a3DraftMessages } from "~/server/llm/orchestrator/a3NotesVault";
import { a4DraftMessages } from "~/server/llm/orchestrator/a4EventsPublisher";
import { a5DraftMessages } from "~/server/llm/orchestrator/a5OrgAdmin";
import { a6DraftMessages } from "~/server/llm/orchestrator/a6ProjectManager";
import type { HandoffPlan } from "~/server/llm/schemas/a1WorkspaceConciergeSchemas";
import { TaskPlanModelOutputSchema } from "~/server/llm/schemas/a2TaskPlannerSchemas";
import { NotesVaultDraftSchema } from "~/server/llm/schemas/a3NotesVaultSchemas";
import { EventsPublisherDraftSchema } from "~/server/llm/schemas/a4EventsPublisherSchemas";
import { OrgAdminDraftSchema } from "~/server/llm/schemas/a5OrgAdminSchemas";
import { ProjectManagerDraftSchema } from "~/server/llm/schemas/a6ProjectManagerSchemas";

import { AGENT_DOMAIN, type EvalCase, type TargetAgent } from "./caseKit";
import { metered, type MeterReading } from "./meter";
import type { Domain, Mode, TurnObservation } from "./scoring";
import {
  a1ContextPack,
  a2ContextPack,
  a3ContextPack,
  a4ContextPack,
  a5ContextPack,
  a6ContextPack,
  EVAL_USER_ID,
  evalProjects,
  FAKE_CTX,
  stubA1Registry,
} from "./workspace";

/** A specialist's part of a multi-agent turn. */
export interface SpecialistResult {
  agent: TargetAgent;
  domain: Domain;
  ok: boolean;
  repairCount: number;
  error?: string;
}

/** A draft-tool call of a single-agent turn. */
export interface DraftCall {
  domain: Domain;
  ok: boolean;
}

export interface TurnResult {
  observation: TurnObservation;
  latencyMs: number;
  meter: MeterReading;
  /** Repairs of the final reply (both modes). */
  finalRepairs: number;
  specialists?: SpecialistResult[];
  draftCalls?: DraftCall[];
  /** The final reply text, kept for reading failures. */
  raw?: string;
}

type AnySchema = z.ZodType<unknown, ZodTypeDef, unknown>;

const DRAFT_DOMAIN: Record<string, Domain> = {
  draftTaskPlan: "tasks",
  draftNotesChange: "notes",
  draftEventChange: "events",
  draftOrgChange: "org",
  draftProjectChange: "projects",
};

const localeOf = (c: EvalCase) => (c.lang === "bg" ? "bg" : "en");

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The messages and schema one specialist drafts from, as the product builds them. */
async function specialistRequest(
  c: EvalCase,
  agent: TargetAgent,
  input: {
    message: string;
    originalMessage?: string;
    handoffContext: Record<string, unknown>;
  },
): Promise<{ messages: ChatMessage[]; schema: AnySchema; purpose: string }> {
  const locale = localeOf(c);
  switch (agent) {
    case "task_planner": {
      const resolved = await resolveA2Project({
        scopeProjectId: c.live?.scopedProjectId,
        handoffContext: input.handoffContext,
        loadProjects: evalProjects,
      });
      const pack = a2ContextPack({
        projectId: resolved.projectId,
        handoffContext: resolved.handoffContext,
        locale,
      });
      return {
        messages: a2DraftMessages(pack, input),
        schema: TaskPlanModelOutputSchema,
        purpose: "a2.draft",
      };
    }
    case "notes_vault":
      return {
        messages: a3DraftMessages(a3ContextPack({ locale }), input),
        schema: NotesVaultDraftSchema,
        purpose: "a3.draft",
      };
    case "events_publisher":
      return {
        messages: a4DraftMessages(a4ContextPack({ locale }), input),
        schema: EventsPublisherDraftSchema,
        purpose: "a4.draft",
      };
    case "org_admin":
      return {
        messages: a5DraftMessages(a5ContextPack({ locale }), input),
        schema: OrgAdminDraftSchema,
        purpose: "a5.draft",
      };
    case "project_manager":
      return {
        messages: a6DraftMessages(a6ContextPack({ locale }), input),
        schema: ProjectManagerDraftSchema,
        purpose: "a6.draft",
      };
  }
}

/** One handoff, as `runHandoff` in `handoff.ts` makes it. Never throws. */
async function runSpecialist(
  c: EvalCase,
  handoff: HandoffPlan,
): Promise<SpecialistResult> {
  const agent = handoff.targetAgent;
  const domain = AGENT_DOMAIN[agent] as Domain;
  const message = handoff.userIntent || c.message;
  const originalMessage = message === c.message ? undefined : c.message;
  try {
    const request = await specialistRequest(c, agent, {
      message,
      originalMessage,
      handoffContext: handoff.context ?? {},
    });
    const parsed = await completeJson({
      messages: request.messages,
      schema: request.schema,
      temperature: 0.2,
      purpose: request.purpose,
      userId: EVAL_USER_ID,
    });
    return parsed.success
      ? { agent, domain, ok: true, repairCount: parsed.repairCount }
      : {
          agent,
          domain,
          ok: false,
          repairCount: parsed.repairCount,
          error: parsed.error,
        };
  } catch (err) {
    return { agent, domain, ok: false, repairCount: 0, error: errorText(err) };
  }
}

function failedTurn(
  error: string,
  latencyMs: number,
  meter: MeterReading,
): TurnResult {
  return {
    observation: {
      intent: null,
      readTools: [],
      writeDomains: [],
      validFirstPass: false,
      validFinal: false,
      exhausted: false,
      error,
    },
    latencyMs,
    meter,
    finalRepairs: 0,
  };
}

export async function runMultiTurn(c: EvalCase): Promise<TurnResult> {
  const startedAt = Date.now();
  const { result, meter, error } = await metered(async () => {
    const { loop, parsed } = await runA1Turn({
      ctx: FAKE_CTX,
      userId: EVAL_USER_ID,
      contextPack: a1ContextPack({
        scopedProjectId: c.live?.scopedProjectId,
        locale: localeOf(c),
      }),
      message: c.message,
      conversationHistory: c.live?.history,
      registry: stubA1Registry([]),
    });
    const handoffs =
      parsed?.success && parsed.data.intent.type === "handoff"
        ? parsed.data.handoffs
        : [];
    // Concurrently, like `handoff.ts`: the turn takes as long as the slowest.
    const specialists = await Promise.all(
      handoffs.map((h) => runSpecialist(c, h)),
    );
    return { loop, parsed, specialists };
  });
  const latencyMs = Date.now() - startedAt;
  if (result === undefined) return failedTurn(error, latencyMs, meter);

  const { loop, parsed, specialists } = result;
  const readTools = loop.toolCallsMade.map((t) => t.name);
  const finalOk = parsed?.success === true;
  return {
    observation: {
      intent: finalOk ? parsed.data.intent.type : null,
      readTools,
      writeDomains: specialists.map((s) => s.domain),
      validFirstPass:
        finalOk &&
        parsed.repairCount === 0 &&
        specialists.every((s) => s.ok && s.repairCount === 0),
      validFinal: finalOk && specialists.every((s) => s.ok),
      exhausted: parsed === null,
    },
    latencyMs,
    meter,
    finalRepairs: parsed?.repairCount ?? 0,
    specialists,
    raw: loop.content,
  };
}

export async function runSingleTurn(c: EvalCase): Promise<TurnResult> {
  const startedAt = Date.now();
  const { result, meter, error } = await metered(() =>
    runSingleAgentTurn({
      ctx: FAKE_CTX,
      userId: EVAL_USER_ID,
      contextPack: a1ContextPack({
        scopedProjectId: c.live?.scopedProjectId,
        locale: localeOf(c),
      }),
      message: c.message,
      conversationHistory: c.live?.history,
      readRegistry: stubA1Registry([]),
    }),
  );
  const latencyMs = Date.now() - startedAt;
  if (result === undefined) return failedTurn(error, latencyMs, meter);

  const { loop, parsed, drafts } = result;
  const draftCalls: DraftCall[] = loop.toolCallsMade
    .filter((t) => t.name in DRAFT_DOMAIN)
    .map((t) => ({ domain: DRAFT_DOMAIN[t.name]!, ok: t.ok }));
  const writeDomains = [...new Set(draftCalls.map((d) => d.domain))];
  const finalOk = parsed?.success === true;
  return {
    observation: {
      intent: finalOk ? parsed.data.intent.type : null,
      readTools: loop.toolCallsMade
        .filter((t) => !(t.name in DRAFT_DOMAIN))
        .map((t) => t.name),
      writeDomains,
      validFirstPass:
        finalOk && parsed.repairCount === 0 && draftCalls.every((d) => d.ok),
      // Repairs allowed: the model may fix a rejected draft on its next call.
      validFinal:
        finalOk &&
        writeDomains.every((d) => drafts.some((r) => r.domain === d)),
      exhausted: parsed === null,
    },
    latencyMs,
    meter,
    finalRepairs: parsed?.repairCount ?? 0,
    draftCalls,
    raw: loop.content,
  };
}

export function runTurn(mode: Mode, c: EvalCase): Promise<TurnResult> {
  return mode === "multi" ? runMultiTurn(c) : runSingleTurn(c);
}
