/**
 * What a user may be told when an AI call fails: a code, and a safe sentence.
 *
 * The chat used to forward `err.message`, and the model client's messages are
 * written for whoever reads the server log: "LLM request failed (400):
 * [{"error":{"message":"API key not valid…"}}]", or the name of the missing
 * environment variable and the advice to edit `.env`. They reached the chat
 * bubble verbatim, in English, whatever the user's language.
 *
 * The code is what the client translates; the sentence is the English fallback
 * for a client that does not know the code. Nothing from the upstream error
 * travels further than the log.
 */

import "server-only";

import {
  LlmHttpError,
  LlmNotConfiguredError,
  LlmQuotaExceededError,
  LlmUnavailableError,
  TruncatedResponseError,
} from "./modelClient";
import { RunBudgetExceededError } from "./runBudget";

export type AiErrorCode =
  | "AI_UNAVAILABLE"
  | "AI_QUOTA"
  | "AI_NOT_CONFIGURED"
  | "AI_BAD_REQUEST"
  | "AI_TRUNCATED"
  | "AI_BUDGET_EXCEEDED"
  | "AI_FAILED";

export const AI_ERROR_MESSAGES: Record<AiErrorCode, string> = {
  AI_UNAVAILABLE:
    "The AI assistant is temporarily unavailable. Please try again in a few minutes.",
  AI_QUOTA:
    "The AI service's usage limit is reached for now. Please try again later.",
  AI_NOT_CONFIGURED: "The AI assistant is not set up on this server.",
  AI_BAD_REQUEST: "The assistant could not process this request.",
  AI_TRUNCATED: "The answer came out too long and was cut off.",
  AI_BUDGET_EXCEEDED: "This request took too long and was stopped.",
  AI_FAILED: "The assistant failed to answer.",
};

/** The code for an error thrown out of an AI call. */
export function aiErrorCode(err: unknown): AiErrorCode {
  if (err instanceof LlmQuotaExceededError) return "AI_QUOTA";
  if (err instanceof LlmUnavailableError) return "AI_UNAVAILABLE";
  if (err instanceof LlmNotConfiguredError) return "AI_NOT_CONFIGURED";
  if (err instanceof RunBudgetExceededError) return "AI_BUDGET_EXCEEDED";
  if (err instanceof TruncatedResponseError) return "AI_TRUNCATED";
  // A 400 is surfaced as itself by the model client: the request was wrong, or
  // — on Gemini — the key was, which it reports as INVALID_ARGUMENT.
  if (err instanceof LlmHttpError && err.status === 400) return "AI_BAD_REQUEST";
  return "AI_FAILED";
}

/** The payload of a failure the client may show: code and safe text only. */
export function publicAiError(err: unknown): { code: AiErrorCode; message: string } {
  const code = aiErrorCode(err);
  return { code, message: AI_ERROR_MESSAGES[code] };
}
