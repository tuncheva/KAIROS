import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * POST /api/ai/chat, with the turn itself mocked.
 *
 * What is under test is the transport around the turn: what is streamed, what
 * is stored once the response has finished, and what happens when the client
 * goes away halfway through.
 */

vi.mock("~/env", () => ({
  env: {
    LLM_BASE_URL: "https://llm.test/v1",
    LLM_API_KEY: "test-key",
    LLM_MODEL: "primary-model",
    AUTH_SECRET: "x".repeat(32),
  },
}));

const afterCallbacks: Array<() => Promise<void> | void> = [];
vi.mock("next/server", () => ({
  after: (fn: () => Promise<void> | void) => {
    afterCallbacks.push(fn);
  },
}));

vi.mock("~/server/auth", () => ({
  auth: vi.fn(async () => ({ user: { id: "user-1" }, expires: "2099-01-01T00:00:00.000Z" })),
}));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/billing/entitlements", () => ({
  entitlementsFor: vi.fn(async () => ({ agentPinning: false, aiRequestsPerDay: 50 })),
}));
const consumeRateLimit = vi.fn(async () => undefined);
vi.mock("~/server/security/rateLimit", () => ({
  consumeRateLimit,
  recordExtraAiCall: vi.fn(async () => undefined),
}));

const runAgentTurn = vi.fn();
vi.mock("~/server/llm/orchestrator/handoff", () => ({
  runAgentTurn,
  handoffReplies: () => [],
}));
vi.mock("~/server/llm/agents/registry", () => ({ isPinnable: () => false }));
vi.mock("~/server/llm/context/pageContext", () => ({
  resolvePageContext: vi.fn(async () => null),
}));

const appendMessage = vi.fn(async () => undefined);
vi.mock("~/server/llm/conversations", () => ({
  appendMessage,
  ensureTitle: vi.fn(async () => undefined),
  maybeSummarize: vi.fn(async () => undefined),
  openConversation: vi.fn(async () => ({
    conversationId: "conv-1",
    messages: [{ role: "user", content: "earlier" }],
    summary: null,
  })),
}));

const { POST } = await import("~/app/api/ai/chat/route");

/** What A1 hands back — including when it falls back after a failure. */
function turnResult(summary: string) {
  return {
    draftId: "a1-draft",
    a1: { answer: { summary } },
    plans: [],
    handoffErrors: [],
  };
}

/**
 * The parts of a `Request` the route reads. Not a real `Request`: the suite
 * runs under jsdom, whose `AbortSignal` the platform `Request` refuses.
 */
function chatRequest(body: Record<string, unknown>, signal?: AbortSignal): Request {
  return {
    json: async () => body,
    headers: new Headers({ "Content-Type": "application/json" }),
    signal: signal ?? new AbortController().signal,
  } as unknown as Request;
}

/** Parse an SSE body into its events. */
function events(text: string): Array<{ event: string; data: unknown }> {
  return text
    .split("\n\n")
    .filter((block) => block.startsWith("event: "))
    .map((block) => {
      const [eventLine, dataLine] = block.split("\n");
      return {
        event: eventLine!.slice("event: ".length),
        data: JSON.parse(dataLine!.slice("data: ".length)) as unknown,
      };
    });
}

async function runAfter() {
  for (const fn of afterCallbacks.splice(0)) await fn();
}

beforeEach(() => {
  vi.clearAllMocks();
  afterCallbacks.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("POST /api/ai/chat", () => {
  /**
   * The assistant row's model and token columns were never filled: the
   * dashboard summed zeros and grouped every turn under "unrecorded".
   */
  it("stores who served the turn and what every call in it cost", async () => {
    const { recordModelCall } = await import("~/server/llm/core/usageMeter");
    runAgentTurn.mockImplementation(async () => {
      // A1's routing call, its answer, then a sub-agent on the fast model.
      recordModelCall({ model: "gemini-3.5-flash-lite", promptTokens: 900, completionTokens: 40, cachedPromptTokens: 0, purpose: "a1#1" });
      recordModelCall({ model: "gemini-3.5-flash-lite", promptTokens: 1200, completionTokens: 150, cachedPromptTokens: 800, purpose: "a1#2" });
      recordModelCall({ model: "gemini-3.1-flash-lite", promptTokens: 700, completionTokens: 300, cachedPromptTokens: 0, purpose: "a2" });
      return turnResult("Готово.");
    });

    const res = await POST(chatRequest({ message: "Планирай седмицата" }));
    await res.text();
    await runAfter();

    const assistant = appendMessage.mock.calls
      .map((c) => (c as unknown[])[1] as Record<string, unknown>)
      .find((m) => m.role === "assistant");
    expect(assistant).toMatchObject({
      model: "gemini-3.5-flash-lite",
      promptTokens: 2800,
      completionTokens: 490,
    });
  });

  it("stores no token counts for a turn that made no model call", async () => {
    runAgentTurn.mockResolvedValue(turnResult("Не мога да помогна с това."));

    const res = await POST(chatRequest({ message: "?" }));
    await res.text();
    await runAfter();

    const assistant = appendMessage.mock.calls
      .map((c) => (c as unknown[])[1] as Record<string, unknown>)
      .find((m) => m.role === "assistant");
    expect(assistant).toMatchObject({ model: null, promptTokens: null, completionTokens: null });
  });

  it("streams the turn and stores both sides of it", async () => {
    runAgentTurn.mockResolvedValue(turnResult("Две задачи."));

    const res = await POST(chatRequest({ message: "Колко задачи?" }));
    const stream = events(await res.text());
    await runAfter();

    expect(stream.map((e) => e.event)).toEqual(["start", "result"]);
    expect(appendMessage.mock.calls.map((c) => (c as unknown[])[1])).toEqual([
      expect.objectContaining({ role: "user", content: "Колко задачи?" }),
      expect.objectContaining({ role: "assistant" }),
    ]);
  });
});

/**
 * The client going away mid-turn: Next aborts `request.signal` and cancels the
 * response stream. A1 answers the abort with its fallback reply, which used to
 * be stored as the assistant's turn — "temporarily unavailable", for an answer
 * nobody saw — and every later `enqueue` threw from inside the turn.
 */
describe("POST /api/ai/chat — the client hanging up", () => {
  function responseAborted() {
    const err = new Error("This operation was aborted");
    err.name = "ResponseAborted";
    return err;
  }

  it("does not store a reply for a turn nobody waited for", async () => {
    const controller = new AbortController();
    runAgentTurn.mockImplementation(async () => {
      controller.abort(responseAborted());
      return turnResult("AI асистентът е временно недостъпен.");
    });

    const res = await POST(chatRequest({ message: "Здравей" }, controller.signal));
    await res.text();
    await runAfter();

    const roles = appendMessage.mock.calls.map((c) => ((c as unknown[])[1] as { role: string }).role);
    expect(roles).toEqual(["user"]);
  });

  it("finishes quietly when callbacks fire after the stream was cancelled", async () => {
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let finished!: (outcome: unknown) => void;
    const turnDone = new Promise((resolve) => (finished = resolve));

    runAgentTurn.mockImplementation(
      async (input: { onToolCall?: (name: string) => void; onAnswerDelta?: (t: string) => void }) => {
        await gate;
        try {
          input.onToolCall?.("listTasks");
          input.onAnswerDelta?.("Две");
          finished("ok");
        } catch (err) {
          finished(err);
          throw err;
        }
        return turnResult("Две задачи.");
      },
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const res = await POST(chatRequest({ message: "Здравей" }, controller.signal));
    const reader = res.body!.getReader();
    await reader.read(); // `start`
    controller.abort(responseAborted());
    await reader.cancel();
    release();

    expect(await turnDone).toBe("ok");
    await runAfter();
    expect(error).not.toHaveBeenCalled();
  });
});
