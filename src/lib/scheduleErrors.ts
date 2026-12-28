/**
 * Why a scheduled run last failed, as the settings screen may say it.
 *
 * The runner used to store `err.message` in `lastError`, and the screen showed
 * it after "Last run failed:" — provider bodies and English sentences in a
 * Bulgarian interface. It stores one of these codes now; each has a line under
 * `settings.ai.scheduleErrors`. A stored value that is not a code (a row
 * written before the change) reads as the generic failure, never as raw text.
 */

export const SCHEDULE_ERROR_CODES = [
  "AI_UNAVAILABLE",
  "AI_QUOTA",
  "AI_NOT_CONFIGURED",
  "AI_BAD_REQUEST",
  "AI_TRUNCATED",
  "AI_BUDGET_EXCEEDED",
  "AI_FAILED",
  "EMAIL_MISSING",
  "EMAIL_FAILED",
  "EMAIL_TURNED_OFF",
] as const;

export type ScheduleErrorCode = (typeof SCHEDULE_ERROR_CODES)[number];

/** The `settings.ai` key for a stored `lastError`. */
export function scheduleErrorKey(stored: string): string {
  const code = (SCHEDULE_ERROR_CODES as readonly string[]).includes(stored)
    ? stored
    : "AI_FAILED";
  return `scheduleErrors.${code}`;
}
