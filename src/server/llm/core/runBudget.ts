/**
 * ADR-0011: the ceilings for one agent run.
 *
 * - Interactive run: at most 16 model calls and 150 s.
 * - Scheduled run: at most 6 model calls and 60 s.
 * - At most 8 tool calls from one model turn, 10 s per tool.
 * - Checked before each call; the run ends with a clear message when a
 *   ceiling is reached.
 *
 * Before this, the only bounds were per call (120 s each, three attempts per
 * model, two models per lane) and the tool loop's 90 s, which only stopped
 * offering tools and never interrupted a call: a turn had no upper limit, and
 * the stream could stay silent long enough for a proxy to cut it.
 *
 * The run lives in async-local storage, like the usage meter, because the
 * calls it bounds are made deep inside agents that do not pass a signal along
 * — a sub-agent's model call is still inside the run, so it is still bounded
 * by the run's deadline and counted against its call ceiling.
 */

import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";

export interface RunBudgetLimits {
  maxModelCalls: number;
  maxDurationMs: number;
}

export const INTERACTIVE_RUN: RunBudgetLimits = {
  maxModelCalls: 16,
  maxDurationMs: 150_000,
};

export const SCHEDULED_RUN: RunBudgetLimits = {
  maxModelCalls: 6,
  maxDurationMs: 60_000,
};

/** ADR-0011: tool calls executed from one model turn; the rest are refused. */
export const MAX_TOOL_CALLS_PER_STEP = 8;

/** ADR-0011: how long one tool may run before its result is given up on. */
export const TOOL_TIMEOUT_MS = 10_000;

/** A ceiling of the run was reached. `code` is what the client translates. */
export class RunBudgetExceededError extends Error {
  readonly code = "AI_BUDGET_EXCEEDED";

  constructor(
    readonly ceiling: "calls" | "time",
    readonly limit: number,
  ) {
    super(
      ceiling === "calls"
        ? `This request needed more than ${String(limit)} model calls and was stopped.`
        : `This request took longer than ${String(Math.round(limit / 1000))} s and was stopped.`,
    );
    this.name = "RunBudgetExceededError";
  }
}

interface RunState {
  limits: RunBudgetLimits;
  calls: number;
  signal: AbortSignal;
}

const storage = new AsyncLocalStorage<RunState>();

/**
 * A signal that aborts when any of `signals` does, with that signal's reason.
 *
 * Hand-rolled rather than `AbortSignal.any`: the unit suite runs under jsdom,
 * whose `AbortSignal` has no `any`.
 */
export function anySignal(signals: Array<AbortSignal | undefined>): AbortSignal {
  const present = signals.filter((s): s is AbortSignal => s !== undefined);
  if (present.length === 1) return present[0]!;
  const controller = new AbortController();
  for (const signal of present) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      return controller.signal;
    }
  }
  for (const signal of present) {
    signal.addEventListener("abort", () => controller.abort(signal.reason), {
      once: true,
    });
  }
  return controller.signal;
}

export class RunBudget {
  /** Aborts at the deadline, or when the caller's own signal does. */
  readonly signal: AbortSignal;
  private readonly deadline = new AbortController();
  private readonly state: RunState;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly limits: RunBudgetLimits,
    external?: AbortSignal,
  ) {
    this.signal = anySignal([external, this.deadline.signal]);
    this.state = { limits, calls: 0, signal: this.signal };
  }

  /** True once the run's own deadline (not the caller) stopped it. */
  get timedOut(): boolean {
    return this.deadline.signal.aborted;
  }

  /** Model calls charged so far. */
  get calls(): number {
    return this.state.calls;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    this.timer = setTimeout(() => {
      this.deadline.abort(new RunBudgetExceededError("time", this.limits.maxDurationMs));
    }, this.limits.maxDurationMs);
    try {
      return await storage.run(this.state, fn);
    } finally {
      clearTimeout(this.timer);
    }
  }
}

/**
 * Charge one model call to the run in progress, or refuse it.
 *
 * Called by `modelClient` before each call, outside a run a no-op. Throws
 * {@link RunBudgetExceededError} once the call ceiling is reached, and the
 * deadline's error once it has passed.
 */
export function chargeModelCall(): void {
  const state = storage.getStore();
  if (!state) return;
  if (state.signal.aborted) {
    throw state.signal.reason instanceof Error
      ? state.signal.reason
      : new RunBudgetExceededError("time", state.limits.maxDurationMs);
  }
  if (state.calls >= state.limits.maxModelCalls) {
    throw new RunBudgetExceededError("calls", state.limits.maxModelCalls);
  }
  state.calls++;
}

/** The run's signal, for a call that was not handed one. */
export function currentRunSignal(): AbortSignal | undefined {
  return storage.getStore()?.signal;
}
