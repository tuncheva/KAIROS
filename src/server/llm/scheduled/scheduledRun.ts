/**
 * The frame every unattended run executes in.
 *
 * Two rules from the ADRs meet here. ADR-0010: what a schedule spends is
 * charged to the user's system window, never the interactive one, so a brief
 * cannot eat the morning's chat budget. ADR-0011: one scheduled run makes at
 * most 6 model calls and takes at most 60 s.
 *
 * The rate limiter and the run budget both live in async-local storage, so
 * wrapping the run is enough: the tool loop's extra iterations and any JSON
 * repair inside it are charged to the system window, and every model call is
 * counted against the scheduled ceiling, however deep it is made.
 */

import "server-only";

import { aiErrorCode } from "~/server/llm/core/errorCodes";
import { RunBudget, SCHEDULED_RUN } from "~/server/llm/core/runBudget";
import { withSystemAiBudget } from "~/server/security/rateLimit";

export function asScheduledRun<T>(fn: () => Promise<T>): Promise<T> {
  return withSystemAiBudget(() => new RunBudget(SCHEDULED_RUN).run(fn));
}

/**
 * What a failed run stores in `lastError`, which the settings screen shows.
 *
 * A code from `SCHEDULE_ERROR_CODES` in `~/lib/scheduleErrors`, translated
 * there; the message itself stays in the log.
 */
export function scheduleErrorCode(err: unknown): string {
  return aiErrorCode(err);
}
