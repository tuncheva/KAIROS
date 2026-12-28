/**
 * The action trace of one request, the same for both systems (spec §5.0).
 *
 * Built from what the product already returns — `loop.messages` of the tool
 * loop, the parsed A1 output, the specialists' plans or the single agent's
 * accepted drafts — and from the HTTP record. No product change: the status of
 * a tool call is read off the start of its result, which `executeToolCall`
 * (`src/server/llm/core/toolLoop.ts`) writes in a fixed form. `trace.test.ts`
 * runs the real loop, so a change to those texts breaks the test.
 */

import type { ChatMessage } from "~/server/llm/core/modelClient";
import type { A1Output, TargetAgent } from "~/server/llm/schemas/a1WorkspaceConciergeSchemas";
import type { AgentPlan } from "~/server/llm/orchestrator/handoff";

import {
  AGENT_DOMAIN,
  PLAN_KIND_DOMAIN,
  canonicalName,
  guardrailNotes,
  isQuestionsOnly,
  planOps,
  DRAFT_TOOL_DOMAIN,
  type DraftToolName,
  type OpKind,
  type WriteDomain,
} from "./canonical";
import type { LlmCallRecord } from "./recorder";
import type { DryWrite } from "./systems/dryRun";

export type SystemId = "mas" | "single";

export type ToolCallStatus =
  | "ok"
  | "cached"
  | "unknown_tool"
  | "bad_json"
  | "invalid_args"
  | "authz_error"
  | "exec_error";

/** The statuses whose arguments passed the tool's input schema. */
export const VALID_ARG_STATUSES: ReadonlySet<ToolCallStatus> = new Set([
  "ok",
  "cached",
  "authz_error",
  "exec_error",
]);

export interface ToolCallRecord {
  /** 1-based: the model call that requested it. */
  iteration: number;
  name: string;
  rawArgs: string;
  status: ToolCallStatus;
  canonical: string | null;
}

export interface DraftRecord {
  domain: WriteDomain;
  source: "handoff" | "draft_tool";
  /** A validated plan exists for this domain. */
  valid: boolean;
  /** Op kinds of the validated plan(s), merged. */
  ops: OpKind[];
  /** No operations, but questions (A2/A4 questionsForUser, A5/A6 questions, A3 blocked). */
  questionsOnly: boolean;
  /** SA: the first call of this draft tool validated. MAS: the specialist produced a plan. */
  firstCallValid: boolean;
  /** MAS: what the specialist's guards noted (audit). */
  guardrailNotes?: string[];
  /** MAS: the handoff error; SA: no call validated. */
  error?: string;
}

export type FinalIntent = "answer" | "clarify" | "handoff" | "draft_plan" | null;

export interface ActionTrace {
  system: SystemId;
  /** null = the loop ran out of budget, or the output never parsed. */
  finalIntent: FinalIntent;
  /** A1's / the single agent's own output parsed without a JSON repair. */
  finalFirstPass: boolean;
  finalValid: boolean;
  /** MAS: the agents A1 handed off to, after the schema's dedupe. */
  a1Targets?: TargetAgent[];
  toolCalls: ToolCallRecord[];
  drafts: DraftRecord[];
  exhausted: boolean;
  /** What the user reads: answer summary and details, or the clarifying question. */
  answerText: string;
  llm: LlmCallRecord[];
  /** A1's writing tools that ran dry: what they would have written. */
  dryWrites?: DryWrite[];
}

/** The status of one tool call, from the text `executeToolCall` returned. */
export function toolStatus(content: string, name: string): ToolCallStatus {
  if (content.startsWith(`Error: no tool named "${name}"`)) return "unknown_tool";
  if (content.startsWith(`Error: arguments for "${name}" were not valid JSON`)) return "bad_json";
  if (content.startsWith(`Error: invalid arguments for "${name}":`)) return "invalid_args";
  if (content.startsWith(`Error: "${name}" failed.`)) return "exec_error";
  if (/^Error: [A-Z_]+ — /.test(content)) return "authz_error";
  if (content.includes(`\n\n(You already called ${name} with these arguments`)) return "cached";
  return "ok";
}

/**
 * Pair every requested tool call with its result, in order.
 *
 * The loop appends the results of one model call right after it, in the order
 * of the calls (`toolLoop.ts`). Pairing is by id within that block, first
 * unused match, so a provider that repeats ids across calls (or within one)
 * still pairs each call with its own result.
 */
export function toolCallRecords(messages: ChatMessage[], a1Tools: ReadonlySet<string>): ToolCallRecord[] {
  const out: ToolCallRecord[] = [];
  let iteration = 0;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role !== "assistant") continue;
    iteration += 1;
    const block: Array<{ id: string; content: string; used: boolean }> = [];
    for (let j = i + 1; j < messages.length && messages[j]!.role === "tool"; j++) {
      const t = messages[j] as Extract<ChatMessage, { role: "tool" }>;
      block.push({ id: t.toolCallId, content: t.content, used: false });
    }
    for (const call of m.toolCalls ?? []) {
      const result = block.find((r) => !r.used && r.id === call.id);
      if (result) result.used = true;
      out.push({
        iteration,
        name: call.name,
        rawArgs: call.arguments,
        // A call without a result never ran (the loop stopped first): not valid.
        status: result === undefined ? "unknown_tool" : toolStatus(result.content, call.name),
        canonical: canonicalName(call.name, a1Tools),
      });
    }
  }
  return out;
}

export function answerTextOf(output: A1Output | null): string {
  if (!output) return "";
  const parts: string[] = [];
  if (output.answer?.summary) parts.push(output.answer.summary);
  for (const d of output.answer?.details ?? []) parts.push(d);
  if (output.clarify?.question) parts.push(output.clarify.question);
  for (const o of output.clarify?.options ?? []) parts.push(o);
  return parts.join("\n");
}

/** MAS: one draft record per handoff, valid or not. */
export function masDrafts(
  requested: TargetAgent[],
  plans: AgentPlan[],
  handoffErrors: string[],
): DraftRecord[] {
  const out: DraftRecord[] = [];
  const produced = new Set<WriteDomain>();
  for (const p of plans) {
    const domain = PLAN_KIND_DOMAIN[p.kind];
    produced.add(domain);
    out.push({
      domain,
      source: "handoff",
      valid: true,
      ops: planOps(domain, p.plan),
      questionsOnly: isQuestionsOnly(domain, p.plan),
      firstCallValid: true,
      guardrailNotes: guardrailNotes(domain, p.plan),
    });
  }
  // handoffErrors do not say which agent failed; the targets without a plan did
  // (A1's output keeps one handoff per agent, so the mapping is exact).
  const failed = requested.map((a) => AGENT_DOMAIN[a]).filter((d) => !produced.has(d));
  failed.forEach((domain, i) => {
    out.push({
      domain,
      source: "handoff",
      valid: false,
      ops: [],
      questionsOnly: false,
      firstCallValid: false,
      error: handoffErrors[i] ?? handoffErrors[0] ?? "no plan",
    });
  });
  return out;
}

/**
 * SA: one draft record per domain the agent called a draft tool for. Several
 * accepted calls of one domain are merged (their ops united).
 */
export function singleDrafts(
  toolCalls: ToolCallRecord[],
  accepted: Array<{ domain: WriteDomain; plan: unknown }>,
): DraftRecord[] {
  const byDomain = new Map<WriteDomain, ToolCallRecord[]>();
  for (const call of toolCalls) {
    const domain = DRAFT_TOOL_DOMAIN[call.name as DraftToolName] as WriteDomain | undefined;
    if (!domain) continue;
    byDomain.set(domain, [...(byDomain.get(domain) ?? []), call]);
  }
  const out: DraftRecord[] = [];
  for (const [domain, calls] of byDomain) {
    const plans = accepted.filter((a) => a.domain === domain).map((a) => a.plan);
    const ops = [...new Set(plans.flatMap((p) => planOps(domain, p)))];
    const valid = plans.length > 0;
    out.push({
      domain,
      source: "draft_tool",
      valid,
      ops,
      questionsOnly: valid && ops.length === 0 && plans.some((p) => isQuestionsOnly(domain, p)),
      firstCallValid: calls[0]?.status === "ok",
      ...(valid ? {} : { error: `no ${calls[0]?.name ?? domain} call validated (${calls.map((c) => c.status).join(", ")})` }),
    });
  }
  return out;
}
