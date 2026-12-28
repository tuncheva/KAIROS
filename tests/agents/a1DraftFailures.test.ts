/**
 * Which failures A1 answers with its "temporarily unavailable" fallback, and
 * which it throws on so the caller can say what really happened.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/env", () => ({ env: { AI_RATE_LIMIT: 50 } }));

const loopFailure: { err: unknown } = { err: null };

vi.mock("~/server/llm/core/toolLoop", () => ({
  runToolLoop: () => Promise.reject(loopFailure.err as Error),
}));
vi.mock("~/server/llm/context/a1ContextBuilder", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  buildA1Context: () =>
    Promise.resolve({
      session: { userId: "u1", name: "Mira", activeOrganizationId: null },
      locale: "en",
      memory: [],
      projects: [],
      organizations: [],
      now: "2026-12-27T09:00:00.000Z",
    }),
}));

const { a1Concierge } = await import("~/server/llm/orchestrator/a1Concierge");
const { LlmNotConfiguredError, TruncatedResponseError } = await import(
  "~/server/llm/core/modelClient"
);
const { RunBudgetExceededError } = await import("~/server/llm/core/runBudget");

const input = (signal?: AbortSignal) => ({
  ctx: { session: { user: { id: "u1" } } } as never,
  agentId: "workspace_concierge" as const,
  message: "What is due today?",
  signal,
});

beforeEach(() => {
  loopFailure.err = null;
});

describe("A1 draft failures", () => {
  it("answers an ordinary model failure with the fallback reply", async () => {
    loopFailure.err = new Error("upstream 503");
    const { outputJson } = await a1Concierge.draft(input());
    expect(outputJson.intent.type).toBe("answer");
    expect(outputJson.answer?.summary).toBeTruthy();
  });

  it.each([
    ["the run's ceiling", new RunBudgetExceededError("calls", 16)],
    ["a cut-off answer", new TruncatedResponseError("{\"answer\":", 4096)],
    ["a server without AI", new LlmNotConfiguredError("LLM_API_KEY_GEMINI is not set")],
  ])("throws %s on instead of the fallback", async (_name, err) => {
    loopFailure.err = err;
    await expect(a1Concierge.draft(input())).rejects.toBe(err);
  });

  it("throws the abort reason when the turn was cancelled", async () => {
    const controller = new AbortController();
    const reason = new RunBudgetExceededError("time", 150_000);
    controller.abort(reason);
    loopFailure.err = new Error("The operation was aborted");
    await expect(a1Concierge.draft(input(controller.signal))).rejects.toBe(reason);
  });
});
