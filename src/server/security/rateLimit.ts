/**
 * Sliding-window rate limiter for AI agent requests.
 *
 * Limit: 50 AI requests per user per 24-hour sliding window (`AI_RATE_LIMIT`).
 * Covers every agent mutation that calls the LLM — A1 drafts, A2/A3/A4 drafts,
 * task generation, PDF extraction. Confirm and apply are not limited: they only
 * write the already-generated plan and cost nothing at the model.
 *
 * State lives in `~/server/security/slidingWindow`, which is Redis-backed when
 * `REDIS_NATIVE_URL` is set. It used to be a module-level `Map`, which meant the
 * limit multiplied by instance count and reset on deploy — for a limiter whose job
 * is capping spend, that was the weakest link.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import { TRPCError } from "@trpc/server";

import { env } from "~/env";
import {
  UsageMeter,
  notePaidExtraCall,
  type TurnUsage,
} from "~/server/llm/core/usageMeter";
import { readWindow, recordHit } from "~/server/security/slidingWindow";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Default maximum AI requests per user per sliding window.
 *
 * The floor, not the rule. Callers pass the ceiling their plan grants
 * (`Entitlements.aiRequestsPerDay`); this is what applies when nobody says. It
 * stays env-configurable because a deployment still needs one number it can turn
 * down in an incident without touching plan definitions.
 */
// Through `env`, which coerces and rejects a non-positive value at boot. The
// previous `parseInt(process.env.AI_RATE_LIMIT ?? "50", 10)` turned a typo into
// NaN, and every `remaining > NaN` comparison is false — a malformed value
// silently blocked all AI requests instead of failing loudly at startup.
const DEFAULT_MAX_REQUESTS_PER_WINDOW = env.AI_RATE_LIMIT;

/** Sliding window duration in milliseconds (24 hours). */
const WINDOW_MS = 24 * 60 * 60 * 1000;

function key(userId: string): string {
  return `ai:${userId}`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface RateLimitStatus {
  allowed: boolean;
  remaining: number;
  limit: number;
  resetsAt: Date;
}

function toStatus(
  count: number,
  oldest: number | null,
  now: number,
  limit: number,
): RateLimitStatus {
  return {
    allowed: count < limit,
    // Clamped at zero, and it has to be. A user who drops from a 200/day plan to
    // a 15/day one with 40 hits already in the window is over the new ceiling, and
    // the honest arithmetic gives -25 — which the UI would render as
    // "-25 requests left".
    remaining: Math.max(0, limit - count),
    limit,
    // The window slides, so budget frees up when the oldest hit ages out.
    resetsAt: new Date((oldest ?? now) + WINDOW_MS),
  };
}

/**
 * Read a user's remaining budget without consuming any of it.
 *
 * `limit` is the plan's ceiling. Passing it per call rather than resolving
 * entitlements in here keeps this module free of the billing layer: the window
 * store is a mechanism, and which number applies to whom is policy.
 */
export async function checkRateLimit(
  userId: string,
  limit: number = DEFAULT_MAX_REQUESTS_PER_WINDOW,
): Promise<RateLimitStatus> {
  const now = Date.now();
  const { count, oldest } = await readWindow(key(userId), WINDOW_MS, now);
  return toStatus(count, oldest, now, limit);
}

/**
 * Consume one request.
 *
 * @throws TRPCError TOO_MANY_REQUESTS when the window is full.
 */
export async function consumeRateLimit(
  userId: string,
  limit: number = DEFAULT_MAX_REQUESTS_PER_WINDOW,
): Promise<RateLimitStatus> {
  const status = await checkRateLimit(userId, limit);

  if (!status.allowed) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: `You've reached your limit for messages to KAIROS. You can send ${status.limit} AI messages per day. Try again after ${status.resetsAt.toLocaleTimeString()}.`,
    });
  }

  const now = Date.now();
  const { count, oldest } = await recordHit(key(userId), WINDOW_MS, now);
  return { ...toStatus(count, oldest, now, limit), allowed: true };
}

/**
 * Record a model call the user did not directly ask for.
 *
 * One chat message can cost several completions: a JSON repair round, a retry
 * after truncation, or each iteration of the tool loop. Those were invisible to
 * the limiter, so a 50/day budget could bill three times that upstream.
 *
 * Deliberately records without checking. Refusing here would abort a request
 * that is already half-done — the budget is enforced at the door, in
 * {@link consumeRateLimit}, and the overshoot is bounded by the loop's own
 * iteration cap.
 */
export async function recordExtraAiCall(userId: string): Promise<void> {
  // Inside a scheduled run the extra call belongs to the system window: the
  // tool loop and JSON repair cannot tell a scheduled turn from a chat one,
  // and charging the interactive window would let a schedule eat the
  // morning's budget — the thing the system window exists to prevent.
  await recordHit(extraCallKey(userId), WINDOW_MS, Date.now());
  notePaidExtraCall();
}

function extraCallKey(userId: string): string {
  return budgetScope.getStore() === "system" ? systemKey(userId) : key(userId);
}

/**
 * Charge the calls of a finished turn that nobody charged on the way.
 *
 * The door pays for one call, the tool loop for its later iterations and JSON
 * repair for its rounds. Everything else a turn does — each sub-agent's first
 * call, a title, a summary — went uncounted, so "N messages a day" capped
 * nothing like N calls. Settling from the turn's usage meter catches all of it
 * without every call site having to remember.
 *
 * Recorded without checking, like {@link recordExtraAiCall}: the turn is over,
 * and the next request meets the ceiling at the door.
 *
 * @param paidAtDoor how many of the turn's calls the caller already consumed.
 */
export async function settleTurnCalls(
  userId: string,
  usage: Pick<TurnUsage, "calls" | "paidExtraCalls">,
  paidAtDoor: number,
): Promise<number> {
  const unpaid = usage.calls.length - paidAtDoor - usage.paidExtraCalls;
  for (let i = 0; i < unpaid; i++) {
    await recordHit(extraCallKey(userId), WINDOW_MS, Date.now());
  }
  return Math.max(0, unpaid);
}

/**
 * Run one AI request that already paid one call at the door, and charge
 * whatever else it made once it is over — failed or not.
 *
 * The chat route settles its turns this way; the tRPC procedures that call a
 * model (a sub-agent draft, `a3.generate`, a Projects-page turn with
 * handoffs) paid only the door, so each sub-agent's own call and every call
 * nobody charged on the way went uncounted.
 */
export async function withSettledAiCalls<T>(
  userId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const meter = new UsageMeter();
  try {
    return await meter.run(fn);
  } finally {
    try {
      await settleTurnCalls(userId, meter.usage(), 1);
    } catch {
      // The limiter's store is down; the request itself is already answered.
    }
  }
}

const budgetScope = new AsyncLocalStorage<"system">();

/**
 * Run a scheduled job so every extra model call inside it is charged to the
 * user's system window rather than their interactive one.
 */
export function withSystemAiBudget<T>(fn: () => Promise<T>): Promise<T> {
  return budgetScope.run("system", fn);
}

/** True inside {@link withSystemAiBudget}: extra calls go to the system window. */
export function isSystemAiBudget(): boolean {
  return budgetScope.getStore() === "system";
}

// ---------------------------------------------------------------------------
// B-4 — the system budget
// ---------------------------------------------------------------------------

/**
 * Scheduled runs are metered separately from what the user asks for.
 *
 * A daily brief that quietly ate one of the user's 50 requests would be a
 * feature charging the person it was supposed to help — and worse, it would do
 * it before they woke up, so the budget they found at 9am would already be down.
 * Proactive work therefore draws on its own window and can never touch the
 * interactive one.
 *
 * The reverse also holds: a user who exhausts their interactive budget still
 * gets tomorrow's brief.
 */
const MAX_SYSTEM_REQUESTS_PER_WINDOW = parseInt(
  process.env.AI_SYSTEM_RATE_LIMIT ?? "20",
  10,
);

function systemKey(userId: string): string {
  return `ai:system:${userId}`;
}

export async function checkSystemRateLimit(
  userId: string,
): Promise<RateLimitStatus> {
  const now = Date.now();
  const { count, oldest } = await readWindow(systemKey(userId), WINDOW_MS, now);
  return {
    allowed: count < MAX_SYSTEM_REQUESTS_PER_WINDOW,
    remaining: Math.max(0, MAX_SYSTEM_REQUESTS_PER_WINDOW - count),
    limit: MAX_SYSTEM_REQUESTS_PER_WINDOW,
    resetsAt: new Date((oldest ?? now) + WINDOW_MS),
  };
}

/**
 * Consume one scheduled run.
 *
 * Returns `false` rather than throwing: a scheduler iterating hundreds of users
 * wants to skip this one and carry on, not unwind a batch.
 */
export async function consumeSystemRateLimit(userId: string): Promise<boolean> {
  const status = await checkSystemRateLimit(userId);
  if (!status.allowed) return false;
  await recordHit(systemKey(userId), WINDOW_MS, Date.now());
  return true;
}
