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
    // No Redis: the real limiter on its in-memory window.
    AI_RATE_LIMIT: 50,
  },
}));

const afterCallbacks: Array<() => Promise<void> | void> = [];
vi.mock("next/server", () => ({
  after: (fn: () => Promise<void> | void) => {
    afterCallbacks.push(fn);
  },
}));

const auth = vi.fn(async () => ({
  user: { id: "user-1" },
  expires: "2099-01-01T00:00:00.000Z",
}));
vi.mock("~/server/auth", () => ({ auth }));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/billing/entitlements", () => ({
  entitlementsFor: vi.fn(async () => ({ agentPinning: false, aiRequestsPerDay: 50 })),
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
const { checkRateLimit } = await import("~/server/security/rateLimit");
const { recordModelCall } = await import("~/server/llm/core/usageMeter");

const call = (model: string, purpose: string) => ({
  model,
  promptTokens: 100,
  completionTokens: 10,
  cachedPromptTokens: 0,
  purpose,
});

/** What A1 hands back — including when it falls back after a failure. */
function turnResult(summary: string) {
  return {
    draftId: "a1-draft",
    a1: { answer: { summary } },
    plans: [],
    handoffErrors: [],
    handoffFailures: [],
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
  auth.mockResolvedValue({ user: { id: "user-1" }, expires: "2099-01-01T00:00:00.000Z" });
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

  /**
   * ADR-0010: every model call counts. The door charged one; each
   * sub-agent's first call, the title and the summary went uncounted.
   */
  it("charges every model call of the turn to the daily limit", async () => {
    auth.mockResolvedValue({ user: { id: "user-budget" }, expires: "2099-01-01T00:00:00.000Z" });
    runAgentTurn.mockImplementation(async () => {
      recordModelCall(call("gemini-3.5-flash-lite", "a1"));
      recordModelCall(call("gemini-3.1-flash-lite", "a2"));
      recordModelCall(call("gemini-3.1-flash-lite", "a4"));
      return turnResult("Готово.");
    });

    const res = await POST(chatRequest({ message: "Планирай и подреди" }));
    await res.text();
    await runAfter();

    // One at the door, two settled after: a turn with two sub-agents costs three.
    expect((await checkRateLimit("user-budget", 50)).remaining).toBe(47);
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

/**
 * A turn could be silent for minutes — reasoning, a slow provider, a backoff —
 * and had no ceiling of its own. A proxy in front of Node cuts a connection
 * that reads nothing for 60 s, so the user saw "the connection closed" while
 * the server kept working.
 */
describe("POST /api/ai/chat — a long turn", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps an idle stream alive with a comment line every 15 s", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let finish!: () => void;
    runAgentTurn.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(turnResult("Готово."));
        }),
    );

    const res = await POST(chatRequest({ message: "Мисли дълго" }));
    const text = res.text();
    await vi.advanceTimersByTimeAsync(31_000);
    finish();

    const body = await text;
    expect(body.match(/^: ping$/gm)).toHaveLength(2);
    expect(events(body).map((e) => e.event)).toEqual(["start", "result"]);
  });

  it("ends a turn at 150 s with a code the client can translate", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    runAgentTurn.mockImplementation(
      (input: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          input.signal.addEventListener("abort", () => reject(input.signal.reason as Error));
        }),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const res = await POST(chatRequest({ message: "Мисли безкрайно" }));
    const text = res.text();
    await vi.advanceTimersByTimeAsync(150_000);

    const last = events(await text).at(-1);
    expect(last).toMatchObject({ event: "error", data: { code: "AI_BUDGET_EXCEEDED" } });
    await runAfter();
    const roles = appendMessage.mock.calls.map((c) => ((c as unknown[])[1] as { role: string }).role);
    expect(roles).toEqual(["user"]);
    error.mockRestore();
  });
});

/**
 * The route forwarded `err.message`, which the model client writes for the
 * log: a provider's response body on a 400, the name of a missing environment
 * variable and the advice to edit `.env` when there is no key.
 */
describe("POST /api/ai/chat — what a failure tells the user", () => {
  const silence = () => vi.spyOn(console, "error").mockImplementation(() => undefined);

  it("sends a code and a safe sentence, never the provider's body", async () => {
    const { LlmHttpError } = await import("~/server/llm/core/modelClient");
    const body =
      '[{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}]';
    runAgentTurn.mockRejectedValue(new LlmHttpError(400, body));
    silence();

    const res = await POST(chatRequest({ message: "Здравей" }));
    const text = await res.text();

    expect(events(text).at(-1)).toEqual({
      event: "error",
      data: { code: "AI_BAD_REQUEST", message: "The assistant could not process this request." },
    });
    expect(text).not.toContain("API key not valid");
  });

  it("does not name the missing configuration", async () => {
    const { LlmNotConfiguredError } = await import("~/server/llm/core/modelClient");
    runAgentTurn.mockRejectedValue(
      new LlmNotConfiguredError("LLM_API_KEY_GEMINI (or LLM_API_KEY) is not set. Add your provider key to .env"),
    );
    silence();

    const text = await (await POST(chatRequest({ message: "Здравей" }))).text();

    expect(events(text).at(-1)?.data).toMatchObject({ code: "AI_NOT_CONFIGURED" });
    expect(text).not.toMatch(/LLM_API_KEY|\.env/);
  });

  it("gives an unexpected failure a generic code", async () => {
    runAgentTurn.mockRejectedValue(new Error("connection to 10.0.0.4:5432 refused"));
    silence();

    const text = await (await POST(chatRequest({ message: "Здравей" }))).text();

    expect(events(text).at(-1)?.data).toMatchObject({ code: "AI_FAILED" });
    expect(text).not.toContain("10.0.0.4");
  });

  it("replaces a sub-agent's raw error with its agent and a code", async () => {
    runAgentTurn.mockResolvedValue({
      ...turnResult("Готово."),
      handoffErrors: ["The assistant could not produce a valid plan: [{\"code\":\"invalid_type\"}]"],
      handoffFailures: [{ agent: "task_planner", code: "AI_FAILED" }],
    });

    const text = await (await POST(chatRequest({ message: "Планирай" }))).text();

    expect(events(text).at(-1)?.data).toMatchObject({
      handoffErrors: [{ agent: "task_planner", code: "AI_FAILED" }],
    });
    expect(text).not.toContain("invalid_type");
    expect(text).not.toContain("handoffFailures");
  });

  it("refuses an over-long message with a code", async () => {
    const res = await POST(chatRequest({ message: "x".repeat(20_001) }));

    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: "MESSAGE_TOO_LONG" });
  });
});

/**
 * No key on the server. The turn used to run anyway: A1 caught the
 * configuration error, answered "temporarily unavailable, try again in a few
 * minutes" — advice that can never work — and the attempt cost a message.
 */
describe("POST /api/ai/chat — no model configured", () => {
  it("says the assistant is not set up, before anything is charged", async () => {
    const { env } = await import("~/env");
    const settings = env as unknown as Record<string, unknown>;
    const key = settings.LLM_API_KEY;
    settings.LLM_API_KEY = "";
    auth.mockResolvedValue({ user: { id: "user-no-key" }, expires: "2099-01-01T00:00:00.000Z" });

    try {
      const res = await POST(chatRequest({ message: "Здравей" }));

      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: "AI_NOT_CONFIGURED" });
      expect(runAgentTurn).not.toHaveBeenCalled();
      expect(appendMessage).not.toHaveBeenCalled();
      // Nothing counted against the day (as in the budget test above, the
      // check reports what was left before its own hit).
      expect((await checkRateLimit("user-no-key", 50)).remaining).toBe(50);
    } finally {
      settings.LLM_API_KEY = key;
    }
  });
});
