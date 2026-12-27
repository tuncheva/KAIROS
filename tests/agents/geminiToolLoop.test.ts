import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { z } from "zod";

/**
 * The real tool loop on the real model client, against a fake of Gemini's
 * OpenAI-compatible endpoint (see `fixtures/geminiOpenAiCompat.ts`).
 *
 * The unit tests in `modelClient.test.ts` and `toolLoop.test.ts` each mock the
 * other half, and that is how a loop that could never finish a Gemini turn
 * passed both: the request the second hop sends is assembled across the two.
 */
vi.mock("~/env", () => ({
  env: {
    LLM_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai",
    LLM_API_KEY: "test-key",
    LLM_MODEL: "gemini-3.5-flash-lite",
    AUTH_SECRET: "x".repeat(32),
  },
}));

const recordExtraAiCall = vi.fn();
vi.mock("~/server/security/rateLimit", () => ({ recordExtraAiCall }));

const { runToolLoop } = await import("~/server/llm/core/toolLoop");
const { resetLlmHealth } = await import("~/server/llm/core/modelClient");
const {
  geminiSignatureViolation,
  geminiTextFrames,
  geminiToolCallFrames,
  sseResponse,
} = await import("./fixtures/geminiOpenAiCompat");

type Ctx = Parameters<typeof runToolLoop>[0]["ctx"];
const ctx = {} as Ctx;

const listTasks = vi.fn();
const listProjects = vi.fn();

const registry = {
  listTasks: {
    name: "listTasks",
    inputSchema: z.object({ projectId: z.number() }).strict(),
    execute: listTasks,
  },
  listProjects: {
    name: "listProjects",
    inputSchema: z.object({ limit: z.number().optional() }).strict(),
    execute: listProjects,
  },
};

const tools = [
  {
    name: "listTasks",
    description: "List the tasks of a project",
    parameters: {
      type: "object",
      properties: { projectId: { type: "number" } },
      required: ["projectId"],
    },
  },
  {
    name: "listProjects",
    description: "List projects",
    parameters: { type: "object", properties: { limit: { type: "number" } } },
  },
];

let fetchMock: ReturnType<typeof vi.fn>;
/** What the fake endpoint answers, in order, when a request passes its checks. */
let script: string[][];

function requestBody(index: number): {
  messages: Array<Record<string, unknown>>;
} {
  const call = fetchMock.mock.calls[index] as unknown as [string, RequestInit];
  return JSON.parse(call[1].body as string) as {
    messages: Array<Record<string, unknown>>;
  };
}

beforeEach(() => {
  resetLlmHealth();
  vi.clearAllMocks();
  listTasks.mockResolvedValue([{ id: 1, title: "Ship it" }, { id: 2, title: "Write docs" }]);
  listProjects.mockResolvedValue([{ id: 7, name: "Festival" }]);
  script = [];
  fetchMock = vi.fn((_url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as Parameters<
      typeof geminiSignatureViolation
    >[0];
    const refusal = geminiSignatureViolation(body);
    if (refusal) return Promise.resolve(refusal);
    const frames = script.shift();
    if (!frames) throw new Error("the fake endpoint ran out of scripted replies");
    return Promise.resolve(sseResponse(frames));
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function run() {
  return runToolLoop({
    ctx,
    userId: "user-1",
    messages: [{ role: "user", content: "Колко задачи има в проект 7?" }],
    tools,
    registry,
  });
}

describe("tool loop on Gemini's OpenAI-compatible endpoint", () => {
  it("finishes a turn that used a tool, sending the thought signature back", async () => {
    script = [
      geminiToolCallFrames([
        { id: "fc-1", name: "listTasks", args: { projectId: 7 }, signature: "SIG-step-1" },
      ]),
      geminiTextFrames("В проект 7 има две задачи."),
    ];

    const result = await run();

    expect(result.content).toBe("В проект 7 има две задачи.");
    expect(listTasks).toHaveBeenCalledWith(ctx, { projectId: 7 });
    // The second hop replays the first step with its signature intact.
    const replayed = requestBody(1).messages.find(
      (m) => m.role === "assistant",
    ) as { tool_calls: Array<Record<string, unknown>> };
    expect(replayed.tool_calls[0]).toMatchObject({
      id: "fc-1",
      function: { name: "listTasks" },
      extra_content: { google: { thought_signature: "SIG-step-1" } },
    });
  });

  it("runs parallel calls of one step as separate calls", async () => {
    script = [
      geminiToolCallFrames([
        { id: "fc-1", name: "listProjects", args: { limit: 5 }, signature: "SIG-1" },
        { id: "fc-2", name: "listTasks", args: { projectId: 7 } },
      ]),
      geminiTextFrames("Готово."),
    ];

    await run();

    expect(listProjects).toHaveBeenCalledWith(ctx, { limit: 5 });
    expect(listTasks).toHaveBeenCalledWith(ctx, { projectId: 7 });
    const toolIds = requestBody(1)
      .messages.filter((m) => m.role === "tool")
      .map((m) => m.tool_call_id);
    expect(toolIds).toEqual(["fc-1", "fc-2"]);
  });

  it("gives calls that came without ids distinct ids across iterations", async () => {
    script = [
      geminiToolCallFrames([{ id: "", name: "listProjects", args: {}, signature: "SIG-1" }]),
      geminiToolCallFrames([{ id: "", name: "listProjects", args: {}, signature: "SIG-2" }]),
      geminiTextFrames("Готово."),
    ];

    await run();

    const ids = requestBody(2)
      .messages.filter((m) => m.role === "tool")
      .map((m) => m.tool_call_id as string);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it("keeps each step's own signature across a three-hop turn", async () => {
    script = [
      geminiToolCallFrames([
        { id: "fc-1", name: "listProjects", args: {}, signature: "SIG-1" },
      ]),
      geminiToolCallFrames([
        { id: "fc-2", name: "listTasks", args: { projectId: 7 }, signature: "SIG-2" },
      ]),
      geminiTextFrames("Готово."),
    ];

    const result = await run();

    expect(result.content).toBe("Готово.");
    const steps = requestBody(2).messages.filter((m) => m.role === "assistant") as Array<{
      tool_calls: Array<{ extra_content?: unknown }>;
    }>;
    expect(steps.map((s) => s.tool_calls[0]!.extra_content)).toEqual([
      { google: { thought_signature: "SIG-1" } },
      { google: { thought_signature: "SIG-2" } },
    ]);
  });
});
