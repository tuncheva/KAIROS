/**
 * The multi-agent system, MAS (spec §2.1): the product's own path.
 *
 * The real `runA1Turn` with A1's prompt and tools, then the real specialists
 * through `dispatchHandoffs` — with `autoApply: false`, so a plan is drafted
 * and never applied (the runner also mocks `autoApply`, as a second guard).
 * `runA1Turn` rather than `a1Concierge.draft`, because `draft` turns a model
 * failure into a ready-made fallback answer that would be scored as an answer.
 */

import { runA1Turn } from "~/server/llm/orchestrator/a1Concierge";
import { dispatchHandoffs, type AgentPlan } from "~/server/llm/orchestrator/handoff";
import type { TargetAgent } from "~/server/llm/schemas/a1WorkspaceConciergeSchemas";
import type { LoopTool } from "~/server/llm/core/toolLoop";
import { A1_READ_TOOLS } from "~/server/llm/tools/a1/readTools";

import { PLAN_KIND_DOMAIN } from "../canonical";
import { answerTextOf, masDrafts, toolCallRecords, type FinalIntent } from "../trace";
import {
  A1_TOOL_SET,
  classifyInfra,
  emptyTrace,
  infraHandoffError,
  requestContext,
  type RunInput,
  type SystemOutcome,
} from "./common";
import { dryRunA1Writes, type DryWrite } from "./dryRun";

export async function runMas(input: RunInput): Promise<SystemOutcome> {
  const { ctx, userId, pack, message, scope } = await requestContext(input);
  const dryWrites: DryWrite[] = [];
  const registry = dryRunA1Writes(A1_READ_TOOLS as unknown as Record<string, LoopTool>, (w) => dryWrites.push(w));

  const t0 = performance.now();
  try {
    const { loop, parsed } = await runA1Turn({ ctx, userId, contextPack: pack, message, registry, signal: input.signal });
    const output = parsed?.success ? parsed.data : null;

    let plans: AgentPlan[] = [];
    let handoffErrors: string[] = [];
    let targets: TargetAgent[] = [];
    if (output?.intent.type === "handoff" && output.handoffs.length > 0) {
      targets = output.handoffs.slice(0, 3).map((h) => h.targetAgent);
      ({ plans, handoffErrors } = await dispatchHandoffs(
        { ctx, message, scope, conversationHistory: [], signal: input.signal },
        output.handoffs,
        { autoApply: false },
      ));
    }
    const latencyMs = performance.now() - t0;

    // A specialist that hit a rate limit is the provider's failure, not the system's.
    const infra = infraHandoffError(handoffErrors);
    if (infra) return { latencyMs, plans: [], trace: emptyTrace("mas"), infra };

    return {
      latencyMs,
      plans: plans.map((p) => ({ domain: PLAN_KIND_DOMAIN[p.kind], plan: p.plan })),
      trace: {
        system: "mas",
        finalIntent: (output?.intent.type ?? null) as FinalIntent,
        finalFirstPass: parsed?.success === true && parsed.repairCount === 0,
        finalValid: parsed?.success === true,
        a1Targets: targets,
        toolCalls: toolCallRecords(loop.messages, A1_TOOL_SET),
        drafts: masDrafts(targets, plans, handoffErrors),
        exhausted: loop.exhausted,
        answerText: answerTextOf(output),
        llm: [],
        ...(dryWrites.length ? { dryWrites } : {}),
      },
    };
  } catch (err) {
    return { latencyMs: performance.now() - t0, plans: [], trace: emptyTrace("mas"), infra: classifyInfra(err) };
  }
}
