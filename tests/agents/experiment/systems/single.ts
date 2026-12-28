/**
 * The single-agent baseline, SA (spec §2.2).
 *
 * The same `runA1Turn` as the product — the same loop, limits, message order,
 * parser and JSON repair — with two inputs swapped: a system prompt that is
 * A1's with the routing taken out, and the union of the tools: A1's 26, five
 * draft tools that stand in for the specialists, and five context tools that
 * return the specialists' context packs. 36 in all. No routing; nothing written.
 */

import type { ToolDefinition } from "~/server/llm/core/modelClient";
import type { LoopTool } from "~/server/llm/core/toolLoop";
import { runA1Turn } from "~/server/llm/orchestrator/a1Concierge";
import { a1WorkspaceConciergeProfile } from "~/server/llm/profiles/a1WorkspaceConcierge";
import { A1_READ_TOOLS } from "~/server/llm/tools/a1/readTools";
import { toolDefinitionsFor } from "~/server/llm/tools/a1/toolDefinitions";

import { answerTextOf, singleDrafts, toolCallRecords, type FinalIntent } from "../trace";
import { CONTEXT_LOOP_TOOLS, CONTEXT_TOOL_DEFINITIONS } from "./contextTools";
import { A1_TOOL_SET, classifyInfra, emptyTrace, requestContext, type RunInput, type SystemOutcome } from "./common";
import { createDraftSink, draftLoopTools, draftToolDefinitions, type DraftSink } from "./draftTools";
import { dryRunA1Writes, type DryWrite } from "./dryRun";
import { buildSinglePrompt } from "./singlePrompt";

export { buildSinglePrompt, PROPOSING_SECTION, SECTION } from "./singlePrompt";

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

/** The single agent's 36 tools: definitions for the model, implementations for the loop. */
export function singleAgentTools(
  sink: DraftSink,
  onWrite?: (w: DryWrite) => void,
): { definitions: ToolDefinition[]; registry: Record<string, LoopTool> } {
  const definitions = [
    ...toolDefinitionsFor(a1WorkspaceConciergeProfile.draftToolAllowlist),
    ...draftToolDefinitions(),
    ...CONTEXT_TOOL_DEFINITIONS,
  ];
  const registry: Record<string, LoopTool> = {
    ...dryRunA1Writes(A1_READ_TOOLS as unknown as Record<string, LoopTool>, onWrite),
    ...draftLoopTools(sink),
    ...CONTEXT_LOOP_TOOLS,
  };
  return { definitions, registry };
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

export async function runSingle(input: RunInput): Promise<SystemOutcome> {
  const { ctx, userId, pack, message } = await requestContext(input);
  const sink = createDraftSink();
  const dryWrites: DryWrite[] = [];
  const { definitions, registry } = singleAgentTools(sink, (w) => dryWrites.push(w));
  const systemPrompt = buildSinglePrompt(pack, message);

  const t0 = performance.now();
  try {
    const { loop, parsed } = await runA1Turn({
      ctx,
      userId,
      contextPack: pack,
      message,
      registry,
      systemPrompt,
      tools: definitions,
      signal: input.signal,
    });
    const latencyMs = performance.now() - t0;
    const toolCalls = toolCallRecords(loop.messages, A1_TOOL_SET);
    const output = parsed?.success ? parsed.data : null;
    return {
      latencyMs,
      plans: sink.plans.map(({ domain, plan }) => ({ domain, plan })),
      trace: {
        system: "single",
        finalIntent: (output?.intent.type ?? null) as FinalIntent,
        finalFirstPass: parsed?.success === true && parsed.repairCount === 0,
        finalValid: parsed?.success === true,
        toolCalls,
        drafts: singleDrafts(toolCalls, sink.plans),
        exhausted: loop.exhausted,
        answerText: answerTextOf(output),
        llm: [],
        ...(dryWrites.length ? { dryWrites } : {}),
      },
    };
  } catch (err) {
    return { latencyMs: performance.now() - t0, plans: [], trace: emptyTrace("single"), infra: classifyInfra(err) };
  }
}
