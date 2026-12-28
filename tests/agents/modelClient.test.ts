import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * `~/env` validates at import time and the client reads its config from there,
 * so it is mocked before the module under test is imported.
 */
vi.mock("~/env", () => ({
  env: {
    LLM_BASE_URL: "https://llm.test/api/v1",
    LLM_API_KEY: "sk-test",
    LLM_MODEL: "primary-model",
    LLM_FALLBACK_MODEL: "fallback-model",
    AUTH_SECRET: "x".repeat(32),
  },
}));

const {
  chatCompletion,
  streamCompletion,
  TruncatedResponseError,
  LlmHttpError,
  LlmUnavailableError,
  isLlmConfigured,
  reasoningEffortSupported,
  resetLlmHealth,
} = await import("~/server/llm/core/modelClient");
/** The mocked env object itself, so a case can switch the backup lane on. */
const { env } = (await import("~/env")) as unknown as {
  env: Record<string, string | undefined>;
};
const { withUserReasoningEffort } = await import(
  "~/server/llm/core/effortScope"
);

/** A minimal OpenAI-shaped completion response. */
function completion(
  message: Record<string, unknown>,
  opts: { finishReason?: string | null; model?: string; usage?: unknown } = {},
) {
  return new Response(
    JSON.stringify({
      model: opts.model ?? "primary-model",
      choices: [
        { index: 0, message, finish_reason: opts.finishReason ?? "stop" },
      ],
      usage: opts.usage ?? {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
      },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function errorResponse(status: number, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify({ error: { message: "upstream" } }), {
    status,
    headers,
  });
}

/** Turn SSE frames into a streaming Response. */
function sseResponse(frames: string[]) {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

const USER = [{ role: "user" as const, content: "hello" }];

/** The JSON body of the nth fetch call. `vi.fn()` mock args are untyped. */
function requestBody(index: number): Record<string, unknown> {
  const call = fetchMock.mock.calls[index] as unknown as [string, RequestInit];
  return JSON.parse(call[1].body as string) as Record<string, unknown>;
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  // Cooldowns are module state; one case's failures must not reorder the next.
  resetLlmHealth();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("modelClient — configuration", () => {
  it("reports configured when base url, key and model are all present", () => {
    expect(isLlmConfigured()).toBe(true);
  });

  /**
   * Asked at the top of the chat route: a throw there was a bare 500 instead
   * of "the assistant is not set up".
   */
  it("reports an unknown provider as not configured rather than throwing", async () => {
    const { env } = await import("~/env");
    const settings = env as unknown as Record<string, unknown>;
    settings.LLM_PROVIDER = "openai";
    try {
      expect(isLlmConfigured()).toBe(false);
    } finally {
      delete settings.LLM_PROVIDER;
    }
  });

  it("does not count the example key from .env.example", async () => {
    const { env } = await import("~/env");
    const settings = env as unknown as Record<string, unknown>;
    settings.LLM_API_KEY = "sk-your-key-here";
    try {
      expect(isLlmConfigured()).toBe(false);
      await expect(chatCompletion({ messages: USER })).rejects.toMatchObject({
        code: "AI_NOT_CONFIGURED",
      });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      settings.LLM_API_KEY = "sk-test";
    }
  });
});

describe("modelClient — responses", () => {
  it("returns content, and keeps reasoning out of it", async () => {
    fetchMock.mockResolvedValue(
      completion({
        role: "assistant",
        content: '{"ok":true}',
        reasoning_content: "let me think about this",
      }),
    );

    const res = await chatCompletion({ messages: USER });

    expect(res.content).toBe('{"ok":true}');
    expect(res.reasoning).toBe("let me think about this");
    expect(res.toolCalls).toEqual([]);
    expect(res.usage).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
    });
  });

  it("surfaces the provider's prompt cache hits", async () => {
    fetchMock.mockResolvedValue(
      completion(
        { role: "assistant", content: "hi" },
        {
          usage: {
            prompt_tokens: 100,
            completion_tokens: 5,
            total_tokens: 105,
            prompt_cache_hit_tokens: 64,
          },
        },
      ),
    );

    const res = await chatCompletion({ messages: USER });
    expect(res.usage?.cachedPromptTokens).toBe(64);
  });

  it("parses tool calls", async () => {
    fetchMock.mockResolvedValue(
      completion(
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "listTasks", arguments: '{"projectId":7}' },
            },
          ],
        },
        { finishReason: "tool_calls" },
      ),
    );

    const res = await chatCompletion({ messages: USER });
    expect(res.toolCalls).toEqual([
      { id: "call_1", name: "listTasks", arguments: '{"projectId":7}' },
    ]);
  });

  it("sends tool definitions and drops jsonMode when tools are present", async () => {
    fetchMock.mockResolvedValue(completion({ role: "assistant", content: "x" }));

    await chatCompletion({
      messages: USER,
      jsonMode: true,
      tools: [{ name: "t", description: "d", parameters: { type: "object" } }],
    });

    const body = requestBody(0);
    expect(body.tools).toHaveLength(1);
    expect(body.tool_choice).toBe("auto");
    // The provider rejects response_format alongside tools.
    expect(body.response_format).toBeUndefined();
  });

  it("requests json_object when jsonMode is set without tools", async () => {
    fetchMock.mockResolvedValue(completion({ role: "assistant", content: "{}" }));

    await chatCompletion({ messages: USER, jsonMode: true });

    const body = requestBody(0);
    expect(body.response_format).toEqual({ type: "json_object" });
  });

  /**
   * Hybrid-thinking models gate reasoning behind a chat-template flag whose shape
   * differs per model. Sending the wrong key fails *silently* — the template
   * ignores it and the model answers with no reasoning — so nothing downstream
   * would catch a regression here. These assert the wire body directly.
   */
  it.each([
    [
      "deepseek-ai/deepseek-v4-flash-0731",
      // "medium" is the strong-tier default with `LLM_REASONING_EFFORT` unset,
      // which is how the env is mocked at the top of this file.
      { thinking: true, reasoning_effort: "medium" },
    ],
    ["nvidia/nemotron-3-super-120b-a12b", { enable_thinking: true }],
  ])("sends the chat template kwargs %s expects", async (model, expected) => {
    fetchMock.mockResolvedValue(completion({ role: "assistant", content: "ok" }));

    await chatCompletion({ messages: USER, model });

    // Top level, not nested under extra_body: that is the shape the NIM reads.
    // The dated suffix on the DeepSeek id is deliberate — entries match by
    // prefix, so a new build of a known family inherits its flags for free.
    expect(requestBody(0).chat_template_kwargs).toEqual(expected);
  });

  /**
   * Kimi K3 takes effort as a *top-level* field, not a chat-template flag, and
   * defaults to "max" when it is absent. Omitting it is therefore not a neutral
   * default — it is the most expensive setting the model has, on every call.
   */
  it("sends a top-level reasoning_effort for models that take one", async () => {
    fetchMock.mockResolvedValue(completion({ role: "assistant", content: "ok" }));

    await chatCompletion({ messages: USER, model: "moonshotai/kimi-k3" });

    const body = requestBody(0);
    expect(body.reasoning_effort).toBe("high");
    // K3 dropped the K2.x flag entirely; sending it back is a silent no-op at
    // best and a template error at worst.
    expect(body).not.toHaveProperty("chat_template_kwargs");
  });

  it("drops the fast tier to the cheapest rung the model offers", async () => {
    fetchMock.mockResolvedValue(completion({ role: "assistant", content: "ok" }));

    await chatCompletion({
      messages: USER,
      model: "moonshotai/kimi-k3",
      tier: "fast",
    });

    // The whole point of a separate tier: titles and JSON repair should never
    // pay the reasoning budget that planning a backlog does.
    expect(requestBody(0).reasoning_effort).toBe("low");
  });

  /**
   * The effort the user picked in the composer replaces the configured default
   * for the whole turn — but only on the strong tier. Titles and JSON repair
   * stay cheap whatever they asked for.
   */
  it("applies the user's effort to strong-tier calls in the turn", async () => {
    fetchMock.mockResolvedValue(completion({ role: "assistant", content: "ok" }));

    await withUserReasoningEffort("max", () =>
      chatCompletion({ messages: USER, model: "moonshotai/kimi-k3" }),
    );

    expect(requestBody(0).reasoning_effort).toBe("max");
  });

  it("keeps the fast tier cheap whatever the user picked", async () => {
    fetchMock.mockResolvedValue(completion({ role: "assistant", content: "ok" }));

    await withUserReasoningEffort("max", () =>
      chatCompletion({
        messages: USER,
        model: "moonshotai/kimi-k3",
        tier: "fast",
      }),
    );

    expect(requestBody(0).reasoning_effort).toBe("low");
  });

  it("resolves the user's effort onto a template ladder without max", async () => {
    fetchMock.mockResolvedValue(completion({ role: "assistant", content: "ok" }));

    await withUserReasoningEffort("max", () =>
      chatCompletion({ messages: USER, model: "deepseek/deepseek-v4-flash" }),
    );

    // "max" is not a rung the template accepts; an unknown value is silently
    // ignored there, so it lands on the nearest cheaper one instead.
    expect(requestBody(0).chat_template_kwargs).toEqual({
      thinking: true,
      reasoning_effort: "high",
    });
  });

  /**
   * Gemini, the default provider, was in neither table: nothing was sent, and
   * the composer's effort menu did nothing. Each model has its own ladder.
   */
  it.each([
    // [model, tier, user's pick, what goes on the wire]
    ["gemini-3.5-flash-lite", "strong", undefined, "low"],
    ["gemini-3.5-flash-lite", "fast", undefined, "minimal"],
    ["gemini-3.5-flash-lite", "strong", "medium", "medium"],
    ["gemini-3.5-flash-lite", "strong", "max", "high"],
    ["gemini-3.8-flash", "strong", undefined, "medium"],
    ["gemini-3.8-flash", "fast", undefined, "low"],
    ["gemini-3.8-flash", "strong", "max", "high"],
    // Every other Gemini 3: only low and high, and medium resolves down.
    ["gemini-3.1-flash-lite", "fast", undefined, "low"],
    ["gemini-3.1-flash-lite", "strong", undefined, "high"],
    ["gemini-3.1-flash-lite", "strong", "medium", "low"],
  ] as const)(
    "sends %s on the %s tier, picked %s, reasoning_effort %s",
    async (model, tier, picked, expected) => {
      fetchMock.mockResolvedValue(completion({ role: "assistant", content: "ok" }));

      const call = () => chatCompletion({ messages: USER, model, tier });
      await (picked ? withUserReasoningEffort(picked, call) : call());

      expect(requestBody(0).reasoning_effort).toBe(expected);
    },
  );

  /**
   * Google: keep every Gemini 3 model at its default temperature, 1.0 —
   * below it, looping or degraded performance. The client sent 0.2, and 0 for
   * JSON repair.
   */
  it("leaves Gemini 3 at its own temperature and sets it for the rest", async () => {
    // A fresh body per call: one Response can be read only once.
    fetchMock.mockImplementation(() => completion({ role: "assistant", content: "ok" }));

    await chatCompletion({ messages: USER, model: "gemini-3.5-flash-lite", temperature: 0 });
    await chatCompletion({ messages: USER, model: "models/gemini-3.1-flash-lite" });
    await chatCompletion({ messages: USER, model: "gemini-2.5-flash", temperature: 0 });
    await chatCompletion({ messages: USER, model: "primary-model" });

    expect(requestBody(0)).not.toHaveProperty("temperature");
    expect(requestBody(1)).not.toHaveProperty("temperature");
    expect(requestBody(2).temperature).toBe(0);
    expect(requestBody(3).temperature).toBe(0.2);
  });

  it("says whether the primary model has an effort dial", () => {
    // The mocked primary is a plain model.
    expect(reasoningEffortSupported()).toBe(false);

    env.LLM_MODEL = "gemini-3.5-flash-lite";
    try {
      expect(reasoningEffortSupported()).toBe(true);
    } finally {
      env.LLM_MODEL = "primary-model";
    }
  });

  it("sends no reasoning_effort for a model without that dial", async () => {
    fetchMock.mockResolvedValue(completion({ role: "assistant", content: "ok" }));

    await chatCompletion({ messages: USER, model: "meta/some-instruct-model" });

    expect(requestBody(0)).not.toHaveProperty("reasoning_effort");
  });

  it("sends no chat template kwargs for a plain instruct model", async () => {
    fetchMock.mockResolvedValue(completion({ role: "assistant", content: "ok" }));

    await chatCompletion({ messages: USER, model: "meta/some-instruct-model" });

    // Absent, not empty: an unlisted model has no thinking mode to switch on.
    expect(requestBody(0)).not.toHaveProperty("chat_template_kwargs");
  });

  it("serializes tool results back to the wire format", async () => {
    fetchMock.mockResolvedValue(completion({ role: "assistant", content: "ok" }));

    await chatCompletion({
      messages: [
        { role: "user", content: "q" },
        {
          role: "assistant",
          content: null,
          toolCalls: [{ id: "call_1", name: "listTasks", arguments: "{}" }],
        },
        { role: "tool", toolCallId: "call_1", content: "[]" },
      ],
    });

    const body = requestBody(0) as unknown as {
      messages: Array<Record<string, unknown>>;
    };

    expect(body.messages[1]).toMatchObject({
      role: "assistant",
      tool_calls: [
        { id: "call_1", type: "function", function: { name: "listTasks" } },
      ],
    });
    expect(body.messages[2]).toEqual({
      role: "tool",
      tool_call_id: "call_1",
      content: "[]",
    });
  });
});

/**
 * Gemini 3 and 4 attach a `thought_signature` to the first tool call of each step
 * and refuse the next request of the turn with a 400 when it does not come back.
 * The shapes are the reconstructed fixtures in `fixtures/geminiOpenAiCompat.ts`.
 */
describe("modelClient — Gemini thought signatures", () => {
  const SIGNED = { google: { thought_signature: "SIG-A" } };

  it("keeps extra_content from a streamed tool call", async () => {
    const { geminiToolCallFrames } = await import("./fixtures/geminiOpenAiCompat");
    fetchMock.mockResolvedValue(
      sseResponse(
        geminiToolCallFrames([
          { id: "fc-a", name: "listProjects", args: {}, signature: "SIG-A" },
        ]),
      ),
    );

    const res = await chatCompletion({ messages: USER });

    expect(res.toolCalls).toEqual([
      { id: "fc-a", name: "listProjects", arguments: "{}", extraContent: SIGNED },
    ]);
  });

  it("keeps extra_content from a non-streamed tool call", async () => {
    fetchMock.mockResolvedValue(
      completion(
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "fc-a",
              type: "function",
              function: { name: "listProjects", arguments: "{}" },
              extra_content: SIGNED,
            },
          ],
        },
        { finishReason: "tool_calls" },
      ),
    );

    const res = await chatCompletion({ messages: USER });
    expect(res.toolCalls[0]?.extraContent).toEqual(SIGNED);
  });

  it("sends extra_content back on the call it came with", async () => {
    fetchMock.mockResolvedValue(completion({ role: "assistant", content: "ok" }));

    await chatCompletion({
      model: "gemini-3.5-flash-lite",
      messages: [
        { role: "user", content: "q" },
        {
          role: "assistant",
          content: null,
          toolCalls: [
            { id: "fc-a", name: "listProjects", arguments: "{}", extraContent: SIGNED },
            { id: "fc-b", name: "listTasks", arguments: '{"projectId":7}' },
          ],
        },
        { role: "tool", toolCallId: "fc-a", content: "[]" },
        { role: "tool", toolCallId: "fc-b", content: "[]" },
      ],
    });

    const body = requestBody(0) as { messages: Array<{ tool_calls?: unknown[] }> };
    expect(body.messages[1]?.tool_calls).toEqual([
      {
        id: "fc-a",
        type: "function",
        function: { name: "listProjects", arguments: "{}" },
        extra_content: SIGNED,
      },
      // Gemini signs only the first call of a parallel step; the second goes
      // back exactly as it came, without one.
      {
        id: "fc-b",
        type: "function",
        function: { name: "listTasks", arguments: '{"projectId":7}' },
      },
    ]);
  });

  it("gives Gemini the documented stand-in for a step it did not sign", async () => {
    fetchMock.mockResolvedValue(completion({ role: "assistant", content: "ok" }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await chatCompletion({
      model: "gemini-3.5-flash-lite",
      messages: [
        { role: "user", content: "q" },
        {
          role: "assistant",
          content: null,
          toolCalls: [
            { id: "c1", name: "listProjects", arguments: "{}" },
            { id: "c2", name: "listTasks", arguments: "{}" },
          ],
        },
        { role: "tool", toolCallId: "c1", content: "[]" },
        { role: "tool", toolCallId: "c2", content: "[]" },
      ],
    });
    warn.mockRestore();

    const body = requestBody(0) as {
      messages: Array<{ tool_calls?: Array<{ extra_content?: unknown }> }>;
    };
    const calls = body.messages[1]?.tool_calls ?? [];
    // A step written by another model (a failover mid-loop) has no signature,
    // and without one the whole request is a 400.
    expect(calls[0]?.extra_content).toEqual({
      google: { thought_signature: "skip_thought_signature_validator" },
    });
    expect(calls[1]).not.toHaveProperty("extra_content");
  });

  it("does not send Google's signature to another provider", async () => {
    fetchMock.mockResolvedValue(completion({ role: "assistant", content: "ok" }));

    await chatCompletion({
      model: "openai/gpt-oss-120b",
      messages: [
        { role: "user", content: "q" },
        {
          role: "assistant",
          content: null,
          toolCalls: [
            {
              id: "fc-a",
              name: "listProjects",
              arguments: "{}",
              extraContent: { ...SIGNED, other: { kept: true } },
            },
          ],
        },
        { role: "tool", toolCallId: "fc-a", content: "[]" },
      ],
    });

    const body = requestBody(0) as {
      messages: Array<{ tool_calls?: Array<{ extra_content?: unknown }> }>;
    };
    expect(body.messages[1]?.tool_calls?.[0]?.extra_content).toEqual({
      other: { kept: true },
    });
  });
});

/**
 * ADR-0011: an interactive run makes at most 16 model calls in at most 150 s,
 * checked before each call. The only bounds used to be per call, so a turn
 * had no upper limit at all.
 */
describe("modelClient — the run budget", () => {
  it("refuses the call past the ceiling without sending it", async () => {
    const { RunBudget, RunBudgetExceededError } = await import("~/server/llm/core/runBudget");
    // A fresh body each time: one Response can only be read once.
    fetchMock.mockImplementation(() => completion({ role: "assistant", content: "ok" }));
    const budget = new RunBudget({ maxModelCalls: 2, maxDurationMs: 60_000 });

    const third = budget.run(async () => {
      await chatCompletion({ messages: USER });
      await chatCompletion({ messages: USER });
      return chatCompletion({ messages: USER });
    });

    await expect(third).rejects.toBeInstanceOf(RunBudgetExceededError);
    await expect(third).rejects.toMatchObject({ code: "AI_BUDGET_EXCEEDED", ceiling: "calls" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("stops a call at the run's deadline, even one given no signal", async () => {
    vi.useFakeTimers();
    const { RunBudget } = await import("~/server/llm/core/runBudget");
    // A provider that accepted the request and never answers.
    fetchMock.mockImplementation(
      // The untyped `vi.fn()` expects a void return; fetch's is a Promise.
      // eslint-disable-next-line @typescript-eslint/no-misused-promises
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason as Error));
        }),
    );
    const budget = new RunBudget({ maxModelCalls: 16, maxDurationMs: 5_000 });

    const pending = budget.run(() => chatCompletion({ messages: USER }));
    const outcome = expect(pending).rejects.toMatchObject({
      code: "AI_BUDGET_EXCEEDED",
      ceiling: "time",
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await outcome;

    // Not a slow model to fail over from: nobody gets a second try.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(budget.timedOut).toBe(true);
  });

  it("charges nothing outside a run", async () => {
    // A fresh body each time: one Response can only be read once.
    fetchMock.mockImplementation(() => completion({ role: "assistant", content: "ok" }));
    for (let i = 0; i < 20; i++) await chatCompletion({ messages: USER });
    expect(fetchMock).toHaveBeenCalledTimes(20);
  });
});

/**
 * The assistant row has columns for the model and the tokens, and nothing
 * filled them: each call's usage stopped here. Every finished call now reports
 * to the turn's meter, with the model the provider says served it.
 */
describe("modelClient — the turn's usage meter", () => {
  it("records every call of a turn with the model that served it", async () => {
    const { withUsageMeter } = await import("~/server/llm/core/usageMeter");
    fetchMock
      .mockResolvedValueOnce(
        completion(
          { role: "assistant", content: "first" },
          {
            model: "served-by-backup",
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          },
        ),
      )
      .mockResolvedValueOnce(
        sseResponse([
          `data: ${JSON.stringify({ model: "primary-model-002", choices: [{ delta: { content: "second" } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55, prompt_cache_hit_tokens: 40 } })}\n\n`,
          "data: [DONE]\n\n",
        ]),
      );

    const { usage } = await withUsageMeter(async () => {
      await chatCompletion({ messages: USER, purpose: "a1#1" });
      await chatCompletion({ messages: USER, purpose: "a1#2" });
    });

    expect(usage).toMatchObject({
      model: "served-by-backup",
      promptTokens: 150,
      completionTokens: 25,
      cachedPromptTokens: 40,
    });
    expect(usage.calls.map((c) => [c.model, c.purpose])).toEqual([
      ["served-by-backup", "a1#1"],
      ["primary-model-002", "a1#2"],
    ]);
  });

  it("records nothing outside a meter", async () => {
    const { withUsageMeter } = await import("~/server/llm/core/usageMeter");
    fetchMock.mockResolvedValue(completion({ role: "assistant", content: "ok" }));

    await chatCompletion({ messages: USER });
    const { usage } = await withUsageMeter(async () => undefined);

    expect(usage.calls).toEqual([]);
    expect(usage.model).toBeNull();
  });
});

/**
 * Next aborts `request.signal` with a `ResponseAborted` when the client goes
 * away — not an `AbortError`. Classified by name, a closed tab looked like a
 * failing model: the chain moved on to the fallback, logged "every LLM
 * candidate failed" and raised `LlmUnavailableError`.
 */
describe("modelClient — the caller hanging up", () => {
  function responseAborted() {
    const err = new Error("This operation was aborted");
    err.name = "ResponseAborted";
    return err;
  }

  /** A typed stand-in for fetch: the shared `vi.fn()` expects a void return. */
  function stubFetch(impl: (url: string, init: RequestInit) => Promise<Response>) {
    fetchMock = vi.fn(impl);
    vi.stubGlobal("fetch", fetchMock);
  }

  it("stops at once on the caller's abort, whatever the error is called", async () => {
    const controller = new AbortController();
    stubFetch((_url, init) => {
      controller.abort(responseAborted());
      return Promise.reject(init.signal!.reason as Error);
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const outcome = chatCompletion({ messages: USER, signal: controller.signal });

    await expect(outcome).rejects.toMatchObject({ name: "ResponseAborted" });
    await expect(outcome).rejects.not.toBeInstanceOf(LlmUnavailableError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("stops a streamed call the same way", async () => {
    const controller = new AbortController();
    stubFetch((_url, init) => {
      controller.abort(responseAborted());
      return Promise.reject(init.signal!.reason as Error);
    });

    const drain = async () => {
      for await (const _ of streamCompletion({ messages: USER, signal: controller.signal })) {
        // nothing arrives
      }
    };

    await expect(drain()).rejects.toMatchObject({ name: "ResponseAborted" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not try the next model when the caller hangs up during a backoff", async () => {
    const controller = new AbortController();
    stubFetch(() => {
      setTimeout(() => controller.abort(responseAborted()), 5);
      return Promise.resolve(errorResponse(503, { "Retry-After": "1" }));
    });

    await expect(
      chatCompletion({ messages: USER, signal: controller.signal }),
    ).rejects.toMatchObject({ name: "ResponseAborted" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

/**
 * OpenAI numbers every streamed tool-call delta with `index`; Gemini's
 * compatible endpoint sends each call whole in its own frame without one. Read
 * as "position in the frame", every call landed in slot 0: the last name with
 * every call's arguments glued together.
 */
describe("modelClient — streamed tool calls without an index", () => {
  const frame = (call: Record<string, unknown>) =>
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [call] } }] })}\n\n`;
  const finish = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`;

  it("keeps calls in separate frames apart", async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        frame({ id: "fc-a", type: "function", function: { name: "listProjects", arguments: '{"limit":5}' } }),
        frame({ id: "fc-b", type: "function", function: { name: "listTasks", arguments: '{"projectId":7}' } }),
        finish,
        "data: [DONE]\n\n",
      ]),
    );

    const res = await chatCompletion({ messages: USER });

    expect(res.toolCalls).toEqual([
      { id: "fc-a", name: "listProjects", arguments: '{"limit":5}' },
      { id: "fc-b", name: "listTasks", arguments: '{"projectId":7}' },
    ]);
  });

  it("keeps two calls of the same tool apart even without ids", async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        frame({ id: "", type: "function", function: { name: "listTasks", arguments: '{"projectId":7}' } }),
        frame({ id: "", type: "function", function: { name: "listTasks", arguments: '{"projectId":8}' } }),
        finish,
        "data: [DONE]\n\n",
      ]),
    );

    const res = await chatCompletion({ messages: USER });

    expect(res.toolCalls.map((c) => c.arguments)).toEqual([
      '{"projectId":7}',
      '{"projectId":8}',
    ]);
  });

  it("still joins argument fragments of one indexed call", async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        frame({ index: 0, id: "c1", type: "function", function: { name: "listTasks", arguments: '{"proj' } }),
        frame({ index: 0, function: { arguments: 'ectId":7}' } }),
        finish,
        "data: [DONE]\n\n",
      ]),
    );

    const res = await chatCompletion({ messages: USER });
    expect(res.toolCalls).toEqual([
      { id: "c1", name: "listTasks", arguments: '{"projectId":7}' },
    ]);
  });

  /**
   * `call_0`, `call_1` repeated every iteration, so one turn's history held
   * different calls under the same `tool_call_id`. Nine alphanumerics is the
   * strictest format a provider is known to enforce (Mistral's).
   */
  it("gives a call without an id one that is unique and portable", async () => {
    const reply = () =>
      sseResponse([
        frame({ type: "function", function: { name: "listProjects", arguments: "{}" } }),
        finish,
        "data: [DONE]\n\n",
      ]);
    fetchMock.mockResolvedValueOnce(reply()).mockResolvedValueOnce(reply());

    const first = (await chatCompletion({ messages: USER })).toolCalls[0]!.id;
    const second = (await chatCompletion({ messages: USER })).toolCalls[0]!.id;

    expect(first).toMatch(/^[a-zA-Z0-9]{9}$/);
    expect(second).toMatch(/^[a-zA-Z0-9]{9}$/);
    expect(first).not.toBe(second);
  });
});

describe("modelClient — truncation", () => {
  /**
   * The configured model spends part of its budget on reasoning before writing
   * any answer, so a too-small budget returns `finish_reason: "length"` with
   * empty content. That is an incomplete response, not a malformed one — sending
   * it to a JSON repair prompt would invent the missing half.
   */
  it("raises TruncatedResponseError when the model hits max_tokens", async () => {
    fetchMock.mockResolvedValue(
      completion(
        { role: "assistant", content: '{"partial":' },
        { finishReason: "length" },
      ),
    );

    await expect(
      chatCompletion({ messages: USER, maxTokens: 64 }),
    ).rejects.toBeInstanceOf(TruncatedResponseError);
  });

  it("does not treat a truncated tool-calling turn as a failure", async () => {
    fetchMock.mockResolvedValue(
      completion(
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { id: "c1", type: "function", function: { name: "t", arguments: "{}" } },
          ],
        },
        { finishReason: "length" },
      ),
    );

    const res = await chatCompletion({ messages: USER });
    expect(res.toolCalls).toHaveLength(1);
  });

  it("never retries a truncated response", async () => {
    fetchMock.mockResolvedValue(
      completion({ role: "assistant", content: "x" }, { finishReason: "length" }),
    );

    await expect(chatCompletion({ messages: USER })).rejects.toBeInstanceOf(
      TruncatedResponseError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("modelClient — retries and fallback", () => {
  it.each([408, 425, 500, 502, 503, 504])(
    "retries HTTP %i",
    async (status) => {
      fetchMock
        .mockResolvedValueOnce(errorResponse(status))
        .mockResolvedValueOnce(completion({ role: "assistant", content: "ok" }));

      const res = await chatCompletion({ messages: USER });

      expect(res.content).toBe("ok");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it.each([400, 401, 403])(
    "fails immediately on HTTP %i, without reaching the fallback",
    async (status) => {
      fetchMock.mockResolvedValue(errorResponse(status));

      // A 400 is a bug in the request and surfaces as itself; a rejected key is
      // an outage from the user's side and gets the user-facing error.
      await expect(chatCompletion({ messages: USER })).rejects.toBeInstanceOf(
        status === 400 ? LlmHttpError : LlmUnavailableError,
      );
      // A malformed request or a bad key fails identically on every attempt and
      // on every model; retrying only spends the user's latency budget.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each([404, 410, 422])(
    "does not retry HTTP %i, but does advance the chain",
    async (status) => {
      fetchMock.mockResolvedValue(errorResponse(status));

      await expect(chatCompletion({ messages: USER })).rejects.toBeInstanceOf(
        LlmUnavailableError,
      );
      // A model this account cannot reach is a property of *that* endpoint, not
      // of the request, so the fallback is worth trying — but only once each: the
      // status is no more retriable on the second model than it was on the first.
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  /**
   * 429 splits in two. A burst limit clears in a moment and says so with
   * `Retry-After`; a per-account quota does not clear at all, and providers
   * signal that by sending no header. Sleeping through the second kind cost the
   * full ladder on both models before reaching one that could answer.
   */
  it("advances the chain immediately on a 429 with no Retry-After", async () => {
    fetchMock
      .mockResolvedValueOnce(errorResponse(429))
      .mockResolvedValueOnce(
        completion({ role: "assistant", content: "from fallback" }, {
          model: "fallback-model",
        }),
      );

    const res = await chatCompletion({ messages: USER });

    expect(res.content).toBe("from fallback");
    // One attempt on the primary, not three: the quota will not clear inside a
    // backoff, so the attempts after the first are pure latency.
    expect(fetchMock.mock.calls.map((_c, i) => requestBody(i).model)).toEqual([
      "primary-model",
      "fallback-model",
    ]);
  });

  it("still retries the same model on a 429 that carries Retry-After", async () => {
    fetchMock
      .mockResolvedValueOnce(errorResponse(429, { "Retry-After": "0" }))
      .mockResolvedValueOnce(completion({ role: "assistant", content: "ok" }));

    const res = await chatCompletion({ messages: USER });

    expect(res.content).toBe("ok");
    // The provider named a wait, so it is a burst limit and the same model is
    // expected to serve the next attempt.
    expect(fetchMock.mock.calls.map((_c, i) => requestBody(i).model)).toEqual([
      "primary-model",
      "primary-model",
    ]);
  });

  it("falls back to the secondary model once the primary is exhausted", async () => {
    fetchMock
      .mockResolvedValueOnce(errorResponse(503))
      .mockResolvedValueOnce(errorResponse(503))
      .mockResolvedValueOnce(errorResponse(503))
      .mockResolvedValueOnce(
        completion({ role: "assistant", content: "from fallback" }, {
          model: "fallback-model",
        }),
      );

    const res = await chatCompletion({ messages: USER });

    expect(res.content).toBe("from fallback");
    expect(res.model).toBe("fallback-model");

    const modelsTried = fetchMock.mock.calls.map(
      (_call, i) => requestBody(i).model,
    );
    expect(modelsTried).toEqual([
      "primary-model",
      "primary-model",
      "primary-model",
      "fallback-model",
    ]);
  });

  it("skips the fallback chain when a model is pinned", async () => {
    fetchMock.mockResolvedValue(errorResponse(503));

    await expect(
      chatCompletion({ messages: USER, model: "pinned" }),
    ).rejects.toBeInstanceOf(LlmUnavailableError);

    const modelsTried = new Set(
      fetchMock.mock.calls.map((_call, i) => requestBody(i).model),
    );
    expect([...modelsTried]).toEqual(["pinned"]);
  });

  it("retries a dropped connection", async () => {
    const networkError = new TypeError("fetch failed");
    fetchMock
      .mockRejectedValueOnce(networkError)
      .mockResolvedValueOnce(completion({ role: "assistant", content: "ok" }));

    const res = await chatCompletion({ messages: USER });
    expect(res.content).toBe("ok");
  });
});

describe("modelClient — wire format of chatCompletion", () => {
  /**
   * NIM withholds headers on a non-streamed request until generation is done, so
   * only a streamed request can tell a dead model from a slow one in 20s.
   */
  it("streams on the wire and assembles one response", async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        'data: {"model":"primary-model","choices":[{"delta":{"reasoning_content":"hmm"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"Здравей"}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"t","arguments":"{}"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n',
        "data: [DONE]\n\n",
      ]),
    );

    const res = await chatCompletion({ messages: USER });

    expect(requestBody(0).stream).toBe(true);
    expect(res).toMatchObject({
      content: "Здравей",
      reasoning: "hmm",
      toolCalls: [{ id: "c1", name: "t", arguments: "{}" }],
      finishReason: "stop",
      usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
    });
  });

  it("raises TruncatedResponseError on a streamed answer cut at max_tokens", async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        'data: {"choices":[{"delta":{"content":"{\\"partial\\":"},"finish_reason":"length"}]}\n\n',
        "data: [DONE]\n\n",
      ]),
    );

    await expect(chatCompletion({ messages: USER })).rejects.toBeInstanceOf(
      TruncatedResponseError,
    );
  });
});

describe("modelClient — failover and health", () => {
  const BACKUP = {
    LLM_BACKUP_BASE_URL: "https://backup.test/v1",
    LLM_BACKUP_API_KEY: "sk-backup",
    LLM_BACKUP_MODEL: "backup-model",
  };

  beforeEach(() => {
    Object.assign(env, BACKUP);
  });

  afterEach(() => {
    for (const key of Object.keys(BACKUP)) delete env[key];
  });

  /** URL, key and model of the nth fetch call. */
  function target(index: number) {
    const [url, init] = fetchMock.mock.calls[index] as unknown as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    return { url, auth: headers.Authorization, model: requestBody(index).model };
  }

  it("moves to the backup provider, with its own key, once the primary lane fails", async () => {
    fetchMock
      .mockResolvedValueOnce(errorResponse(404))
      .mockResolvedValueOnce(errorResponse(404))
      .mockResolvedValueOnce(completion({ role: "assistant", content: "from backup" }));

    const res = await chatCompletion({ messages: USER });

    expect(res.content).toBe("from backup");
    expect(target(2)).toEqual({
      url: "https://backup.test/v1/chat/completions",
      auth: "Bearer sk-backup",
      model: "backup-model",
    });
  });

  /**
   * A rejected key dooms every model on that gateway, but not a gateway with a
   * different key — which is the whole reason the backup lane exists.
   */
  it("skips the rest of a lane on 401, but still tries the backup", async () => {
    fetchMock
      .mockResolvedValueOnce(errorResponse(401))
      .mockResolvedValueOnce(completion({ role: "assistant", content: "ok" }));

    await chatCompletion({ messages: USER });

    expect(fetchMock.mock.calls.map((_c, i) => target(i).model)).toEqual([
      "primary-model",
      "backup-model",
    ]);
  });

  it("demotes a model that failed, so the next request skips its wait", async () => {
    fetchMock
      .mockResolvedValueOnce(errorResponse(410))
      .mockResolvedValueOnce(completion({ role: "assistant", content: "a" }))
      .mockResolvedValueOnce(completion({ role: "assistant", content: "b" }));

    await chatCompletion({ messages: USER });
    await chatCompletion({ messages: USER });

    // Second request: the retired primary has dropped behind the fallback.
    expect(target(2).model).toBe("fallback-model");
  });

  it("still tries a demoted model when every candidate is cooling down", async () => {
    fetchMock.mockResolvedValue(errorResponse(404));
    await expect(chatCompletion({ messages: USER })).rejects.toBeInstanceOf(
      LlmUnavailableError,
    );

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(completion({ role: "assistant", content: "back" }));

    const res = await chatCompletion({ messages: USER });
    expect(res.content).toBe("back");
  });

  it("advances at once when a request sends no first byte", async () => {
    vi.useFakeTimers();
    // A gateway that accepted the request and never answers: settles only on abort.
    fetchMock.mockImplementationOnce(
      // The untyped `vi.fn()` expects a void return; fetch's is a Promise.
      // eslint-disable-next-line @typescript-eslint/no-misused-promises
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason as Error);
          });
        }),
    );
    fetchMock.mockResolvedValueOnce(completion({ role: "assistant", content: "fallback" }));

    const pending = chatCompletion({ messages: USER });
    await vi.advanceTimersByTimeAsync(20_000);
    const res = await pending;

    expect(res.content).toBe("fallback");
    // One silent attempt on the primary, not three.
    expect(fetchMock.mock.calls.map((_c, i) => target(i).model)).toEqual([
      "primary-model",
      "fallback-model",
    ]);
  });
});

describe("modelClient — streaming", () => {
  it("yields reasoning and content separately, then a done event", async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        'data: {"model":"primary-model","choices":[{"delta":{"reasoning_content":"hmm"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":" world"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n',
        "data: [DONE]\n\n",
      ]),
    );

    const events = [];
    for await (const event of streamCompletion({ messages: USER })) {
      events.push(event);
    }

    expect(events.filter((e) => e.type === "reasoning")).toEqual([
      { type: "reasoning", text: "hmm" },
    ]);
    expect(
      events.filter((e) => e.type === "content").map((e) => e.text),
    ).toEqual(["Hello", " world"]);

    const done = events.at(-1);
    expect(done).toMatchObject({
      type: "done",
      content: "Hello world",
      reasoning: "hmm",
      finishReason: "stop",
      usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
    });
  });

  it("requests usage accounting for streamed calls", async () => {
    fetchMock.mockResolvedValue(sseResponse(["data: [DONE]\n\n"]));

    for await (const _ of streamCompletion({ messages: USER })) {
      // drain
    }

    const body = requestBody(0);
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
  });

  it("reassembles tool call fragments split across frames", async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"listTasks","arguments":"{\\"proj"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ectId\\":7}"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
        "data: [DONE]\n\n",
      ]),
    );

    const events = [];
    for await (const event of streamCompletion({ messages: USER })) {
      events.push(event);
    }

    expect(events.at(-1)).toMatchObject({
      type: "done",
      toolCalls: [
        { id: "call_1", name: "listTasks", arguments: '{"projectId":7}' },
      ],
    });
  });

  it("survives a malformed frame instead of failing the whole stream", async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        "data: {not json}\n\n",
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
        "data: [DONE]\n\n",
      ]),
    );

    const events = [];
    for await (const event of streamCompletion({ messages: USER })) {
      events.push(event);
    }

    expect(events.at(-1)).toMatchObject({ type: "done", content: "ok" });
  });

  it("handles a frame split across two network chunks", async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        'data: {"choices":[{"delta":{"con',
        'tent":"split"}}]}\n\n',
        "data: [DONE]\n\n",
      ]),
    );

    const events = [];
    for await (const event of streamCompletion({ messages: USER })) {
      events.push(event);
    }

    expect(events.at(-1)).toMatchObject({ type: "done", content: "split" });
  });
});

/**
 * Gemini's OpenAI layer folds `system` messages into one instruction and has
 * been reported to keep only the last. A1 sends four, two after the history.
 */
describe("modelClient — system messages on Gemini", () => {
  const TURN = [
    { role: "system" as const, content: "You are the concierge." },
    { role: "system" as const, content: "Summary: earlier turns." },
    { role: "user" as const, content: "Earlier question" },
    { role: "assistant" as const, content: "Earlier answer" },
    { role: "system" as const, content: "Reply in Bulgarian." },
    { role: "user" as const, content: "Здравей" },
  ];

  it("sends one system message and keeps the later ones in place as instructions", async () => {
    fetchMock.mockResolvedValue(completion({ role: "assistant", content: "ok" }));

    await chatCompletion({ messages: TURN, model: "gemini-3.5-flash-lite" });

    const sent = requestBody(0).messages as Array<{ role: string; content: string }>;
    expect(sent.filter((m) => m.role === "system")).toHaveLength(1);
    expect(sent[0]!.content).toContain("You are the concierge.");
    expect(sent[0]!.content).toContain("Summary: earlier turns.");
    expect(sent.map((m) => m.role)).toEqual(["system", "user", "assistant", "user", "user"]);
    expect(sent[3]!.content).toContain("Reply in Bulgarian.");
    expect(sent[3]!.content).toMatch(/^\[System instruction/);
    expect(sent[4]).toEqual({ role: "user", content: "Здравей" });
  });

  it("leaves other providers' messages as they are", async () => {
    fetchMock.mockResolvedValue(completion({ role: "assistant", content: "ok" }));

    await chatCompletion({ messages: TURN, model: "primary-model" });

    const sent = requestBody(0).messages as Array<{ role: string }>;
    expect(sent.map((m) => m.role)).toEqual(TURN.map((m) => m.role));
  });
});

describe("modelClient — a spent quota", () => {
  it("tells a quota from an outage once the chain runs out", async () => {
    // 429 without Retry-After on every candidate: the quota is gone.
    fetchMock.mockImplementation(() => Promise.resolve(errorResponse(429)));
    const { LlmQuotaExceededError } = await import("~/server/llm/core/modelClient");
    const { aiErrorCode } = await import("~/server/llm/core/errorCodes");

    const err = await chatCompletion({ messages: USER }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(LlmQuotaExceededError);
    // Still "unavailable" to every caller that only asks whether the model answered.
    expect(err).toBeInstanceOf(LlmUnavailableError);
    expect(aiErrorCode(err)).toBe("AI_QUOTA");
  });

  it("keeps an outage an outage", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(errorResponse(503)));
    const { aiErrorCode } = await import("~/server/llm/core/errorCodes");
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 1000 });

    const err = await chatCompletion({ messages: USER }).catch((e: unknown) => e);

    expect(aiErrorCode(err)).toBe("AI_UNAVAILABLE");
  });
});
