/**
 * A scheduled run's failure, as the settings screen shows it.
 *
 * `lastError` used to hold `err.message` — a provider body, an English
 * sentence — and the screen printed it after "Last run failed:". It holds a
 * code now, and each code has a line in both interface languages.
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("~/env", () => ({ env: { AI_RATE_LIMIT: 50 } }));

const { scheduleErrorCode } = await import("~/server/llm/scheduled/scheduledRun");
const { LlmHttpError, LlmUnavailableError } = await import("~/server/llm/core/modelClient");
const { AI_ERROR_MESSAGES } = await import("~/server/llm/core/errorCodes");
const { SCHEDULE_ERROR_CODES, scheduleErrorKey } = await import("~/lib/scheduleErrors");

import bg from "~/i18n/messages/bg.json";
import en from "~/i18n/messages/en.json";

describe("schedule errors", () => {
  it("stores a code, never the upstream message", () => {
    const leaky = new LlmHttpError(
      400,
      '[{"error":{"message":"API key not valid"}}]',
    );
    const stored = scheduleErrorCode(leaky);
    expect(stored).toBe("AI_BAD_REQUEST");
    expect(stored).not.toContain("API key");
    expect(scheduleErrorCode(new Error("boom: secret detail"))).toBe("AI_FAILED");
    expect(scheduleErrorCode(new LlmUnavailableError("x"))).toBe("AI_UNAVAILABLE");
  });

  it("knows every code the AI layer can produce", () => {
    for (const code of Object.keys(AI_ERROR_MESSAGES)) {
      expect(SCHEDULE_ERROR_CODES).toContain(code);
    }
  });

  it("reads an old free-text value as the generic failure", () => {
    expect(scheduleErrorKey("LLM request failed (500): upstream body")).toBe(
      "scheduleErrors.AI_FAILED",
    );
    expect(scheduleErrorKey("EMAIL_FAILED")).toBe("scheduleErrors.EMAIL_FAILED");
  });

  it("has a Bulgarian and an English line for every code", () => {
    const lines = (m: unknown) =>
      (m as { settings: { ai: { scheduleErrors: Record<string, string> } } }).settings.ai
        .scheduleErrors;
    for (const code of SCHEDULE_ERROR_CODES) {
      expect(lines(en)[code], `en ${code}`).toBeTruthy();
      expect(lines(bg)[code], `bg ${code}`).toBeTruthy();
      expect(lines(bg)[code]).not.toBe(lines(en)[code]);
    }
  });
});
