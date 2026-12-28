/**
 * What both systems share: the request's context, the error triage, and the
 * outcome shape the runner records.
 */

import { buildA1Context, type A1ContextPack } from "~/server/llm/context/a1ContextBuilder";
import {
  LlmHttpError,
  LlmTimeoutError,
  LlmUnavailableError,
} from "~/server/llm/core/modelClient";
import type { TRPCContext } from "~/server/api/trpc";
import { a1WorkspaceConciergeProfile } from "~/server/llm/profiles/a1WorkspaceConcierge";

import type { ExperimentCase, Lang } from "../cases";
import type { FixtureHandle } from "../fixture/load";
import type { ActionTrace, SystemId } from "../trace";
import type { WriteDomain } from "../canonical";

export const A1_TOOL_SET: ReadonlySet<string> = new Set(a1WorkspaceConciergeProfile.draftToolAllowlist);

export interface RunInput {
  c: ExperimentCase;
  lang: Lang;
  fx: FixtureHandle;
  signal?: AbortSignal;
}

export type InfraKind = "http_429" | "http_5xx" | "http_4xx" | "timeout" | "unavailable" | "model_mismatch" | "error";

export interface SystemOutcome {
  trace: ActionTrace;
  /** From the start of the turn to the end of the last specialist (MAS) or the parse (SA); gross of throttle waits. */
  latencyMs: number;
  /** The plans as produced (MAS) or accepted (SA), for the record. */
  plans: Array<{ domain: WriteDomain; plan: unknown }>;
  infra?: { kind: InfraKind; detail: string };
}

export interface RequestContext {
  ctx: TRPCContext;
  userId: string;
  pack: A1ContextPack;
  message: string;
  scope?: { projectId: number };
}

/** The acting user's context, the case's scope and A1's real context pack. */
export async function requestContext(input: RunInput): Promise<RequestContext> {
  const ctx = input.fx.ctxFor("desi");
  const scope = input.c.scope ? { projectId: input.fx.projects[input.c.scope.projectKey] } : undefined;
  const pack = await buildA1Context(ctx, scope);
  return { ctx, userId: input.fx.users.desi, pack, message: input.c.message[input.lang], scope };
}

function infraOfMessage(message: string): InfraKind | null {
  if (message.includes('LLM request failed (429)')) return "http_429";
  if (/LLM request failed \(5\d\d\)/.test(message)) return "http_5xx";
  if (/LLM sent no response headers|LLM request exceeded its/.test(message)) return "timeout";
  if (message.includes('The AI assistant is temporarily unavailable')) return "unavailable";
  return null;
}

/**
 * Infrastructure, not the model (spec §13.3): rate limits, server errors,
 * timeouts, an exhausted chain. Anything else that escapes a turn is a bug in
 * the harness or the product, and is kept apart as `error` — retried the same
 * way, but never mixed into the model's score.
 */
export function classifyInfra(err: unknown): { kind: InfraKind; detail: string } {
  const detail = err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 500) : String(err).slice(0, 500);
  if (err instanceof LlmUnavailableError) {
    const cause = err.cause;
    if (cause instanceof LlmHttpError && cause.status === 429) return { kind: "http_429", detail };
    return { kind: "unavailable", detail };
  }
  if (err instanceof LlmHttpError) {
    if (err.status === 429) return { kind: "http_429", detail };
    if (err.status >= 500) return { kind: "http_5xx", detail };
    return { kind: "http_4xx", detail };
  }
  if (err instanceof LlmTimeoutError) return { kind: "timeout", detail };
  const byMessage = err instanceof Error ? infraOfMessage(err.message) : null;
  return { kind: byMessage ?? "error", detail };
}

/** A specialist's error that was infrastructure, judged by the text `dispatchHandoffs` keeps. */
export function infraHandoffError(handoffErrors: string[]): { kind: InfraKind; detail: string } | null {
  for (const e of handoffErrors) {
    const kind = infraOfMessage(e);
    if (kind) return { kind, detail: e.slice(0, 500) };
  }
  return null;
}

export function emptyTrace(system: SystemId): ActionTrace {
  return {
    system,
    finalIntent: null,
    finalFirstPass: false,
    finalValid: false,
    toolCalls: [],
    drafts: [],
    exhausted: false,
    answerText: "",
    llm: [],
  };
}
