/**
 * What one AI turn cost: every model call made inside it, and who served it.
 *
 * The assistant row in `ai_messages` has columns for the model and the tokens,
 * and the AI dashboard sums them — but nothing filled them: the usage of each
 * call stopped in `modelClient` and the tool loop, and a turn is A1 plus its
 * tool iterations plus any sub-agents and JSON repairs, each with its own call.
 * Threading a usage total through every agent's return type would touch every
 * agent; a meter in async-local storage sees every call the turn makes, however
 * deep, because `modelClient` reports each one to it.
 *
 * Outside a meter, recording is a no-op: scheduled runs, scripts and tests do
 * not pay for it.
 */

import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";

export interface MeteredCall {
  /** The model the provider says served the call, not the one asked for. */
  model: string;
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
  purpose: string;
}

export interface TurnUsage {
  /** Successful model calls, in the order they finished. */
  calls: MeteredCall[];
  /** The model that served the turn's first call — the one that read the message. */
  model: string | null;
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
}

const storage = new AsyncLocalStorage<MeteredCall[]>();

/** Run `fn` with a fresh meter, and hand back what it recorded. */
export async function withUsageMeter<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; usage: TurnUsage }> {
  const calls: MeteredCall[] = [];
  const result = await storage.run(calls, fn);
  return { result, usage: summarizeUsage(calls) };
}

/** Called by `modelClient` once per successful completion. */
export function recordModelCall(call: MeteredCall): void {
  storage.getStore()?.push(call);
}

export function summarizeUsage(calls: readonly MeteredCall[]): TurnUsage {
  return {
    calls: [...calls],
    model: calls[0]?.model ?? null,
    promptTokens: calls.reduce((sum, c) => sum + c.promptTokens, 0),
    completionTokens: calls.reduce((sum, c) => sum + c.completionTokens, 0),
    cachedPromptTokens: calls.reduce((sum, c) => sum + c.cachedPromptTokens, 0),
  };
}
