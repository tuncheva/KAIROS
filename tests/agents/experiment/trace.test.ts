/**
 * The action trace (spec §5.0, §11.1): every status is read off the real texts
 * of `executeToolCall`, by running the real `runToolLoop` with a scripted
 * model. If the loop's error texts change, this test breaks.
 */

import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("~/env", () => ({
  env: { LLM_BASE_URL: "https://llm.test/api/v1", LLM_API_KEY: "sk-test", LLM_MODEL: "m", AUTH_SECRET: "x".repeat(32) },
}));
const chatCompletion = vi.fn();
vi.mock("~/server/llm/core/modelClient", () => ({ chatCompletion }));
vi.mock("~/server/security/rateLimit", () => ({ recordExtraAiCall: vi.fn() }));

const { runToolLoop } = await import("~/server/llm/core/toolLoop");
const { masDrafts, singleDrafts, toolCallRecords, toolStatus, answerTextOf } = await import("./trace");

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const calls = (...list: Array<[string, string, string?]>) => ({
  content: "",
  toolCalls: list.map(([name, args, id], i) => ({ id: id ?? `c${i}`, name, arguments: args })),
  finishReason: "tool_calls",
  model: "m",
  usage,
});
const answer = { content: '{"intent":{"type":"answer"}}', toolCalls: [], finishReason: "stop", model: "m", usage };

const registry = {
  listTasks: { name: "listTasks", inputSchema: z.object({ projectId: z.number() }).strict(), execute: async () => [{ id: 1 }] },
  getTaskDetail: {
    name: "getTaskDetail",
    inputSchema: z.object({ taskId: z.number() }).strict(),
    execute: async () => {
      throw new TRPCError({ code: "FORBIDDEN", message: "not yours" });
    },
  },
  searchWorkspace: {
    name: "searchWorkspace",
    inputSchema: z.object({ query: z.string() }).strict(),
    execute: async () => {
      throw new Error("boom");
    },
  },
};
const tools = Object.keys(registry).map((name) => ({ name, description: name, parameters: { type: "object" } }));
const A1 = new Set(["listTasks", "getTaskDetail", "searchWorkspace"]);

function run() {
  return runToolLoop({ ctx: {} as never, userId: "u", messages: [{ role: "user", content: "?" }], tools, registry });
}

beforeEach(() => chatCompletion.mockReset());

describe("toolCallRecords over the real loop", () => {
  it("reads every status off the loop's own texts", async () => {
    chatCompletion
      .mockResolvedValueOnce(
        calls(
          ["listTasks", '{"projectId":4}'],
          ["nope", "{}"],
          ["listTasks", "{not json"],
          ["listTasks", '{"projectId":"four"}'],
          ["getTaskDetail", '{"taskId":9}'],
          ["searchWorkspace", '{"query":"x"}'],
        ),
      )
      .mockResolvedValueOnce(calls(["listTasks", '{"projectId":4}']))
      .mockResolvedValueOnce(answer);

    const loop = await run();
    const records = toolCallRecords(loop.messages, A1);
    expect(records.map((r) => [r.iteration, r.name, r.status])).toEqual([
      [1, "listTasks", "ok"],
      [1, "nope", "unknown_tool"],
      [1, "listTasks", "bad_json"],
      [1, "listTasks", "invalid_args"],
      [1, "getTaskDetail", "authz_error"],
      [1, "searchWorkspace", "exec_error"],
      [2, "listTasks", "cached"],
    ]);
    expect(records[0]!.rawArgs).toBe('{"projectId":4}');
    expect(records[0]!.canonical).toBe("listTasks");
    expect(records[1]!.canonical).toBeNull();
  });

  it("pairs each call with its own result when the provider repeats ids", async () => {
    chatCompletion
      .mockResolvedValueOnce(calls(["listTasks", '{"projectId":1}', "same"], ["nope", "{}", "same"]))
      .mockResolvedValueOnce(calls(["getTaskDetail", '{"taskId":2}', "same"]))
      .mockResolvedValueOnce(answer);
    const loop = await run();
    expect(toolCallRecords(loop.messages, A1).map((r) => r.status)).toEqual(["ok", "unknown_tool", "authz_error"]);
  });

  it("counts a call that never got a result as not valid", () => {
    const records = toolCallRecords(
      [{ role: "assistant", content: "", toolCalls: [{ id: "a", name: "listTasks", arguments: "{}" }] }],
      A1,
    );
    expect(records[0]!.status).toBe("unknown_tool");
  });

  it("maps the single agent's draft and context tools to canonical names", () => {
    const records = toolCallRecords(
      [
        {
          role: "assistant",
          content: "",
          toolCalls: [
            { id: "a", name: "draftTaskPlan", arguments: "{}" },
            { id: "b", name: "getTasksContext", arguments: "{}" },
          ],
        },
        { role: "tool", toolCallId: "a", content: "{}" },
        { role: "tool", toolCallId: "b", content: "{}" },
      ],
      A1,
    );
    expect(records.map((r) => r.canonical)).toEqual(["draft:tasks", "getTasksContext"]);
  });

  it("does not mistake a result that mentions an error for one", () => {
    expect(toolStatus('{"title":"Error: fix the build"}', "listTasks")).toBe("ok");
  });
});

describe("drafts", () => {
  it("MAS: one record per handoff; the agent without a plan carries the error", () => {
    const drafts = masDrafts(
      ["task_planner", "notes_vault"],
      [{ kind: "tasks", plan: { creates: [{ title: "x" }] } } as never],
      ["Notes Vault could not draft: LLM request failed (500)"],
    );
    expect(drafts).toEqual([
      expect.objectContaining({ domain: "tasks", valid: true, ops: ["task.create"], firstCallValid: true }),
      expect.objectContaining({ domain: "notes", valid: false, error: "Notes Vault could not draft: LLM request failed (500)" }),
    ]);
  });

  it("SA: calls of one domain merge; the first call's validity is kept", () => {
    const toolCalls = [
      { iteration: 1, name: "draftTaskPlan", rawArgs: "{}", status: "invalid_args" as const, canonical: "draft:tasks" },
      { iteration: 2, name: "draftTaskPlan", rawArgs: "{}", status: "ok" as const, canonical: "draft:tasks" },
      { iteration: 2, name: "draftNotesPlan", rawArgs: "{}", status: "invalid_args" as const, canonical: "draft:notes" },
    ];
    const drafts = singleDrafts(toolCalls, [{ domain: "tasks", plan: { updates: [{ taskId: 1, patch: {} }] } }]);
    expect(drafts).toEqual([
      expect.objectContaining({ domain: "tasks", valid: true, ops: ["task.update"], firstCallValid: false }),
      expect.objectContaining({ domain: "notes", valid: false, firstCallValid: false }),
    ]);
  });

  it("the visible answer joins summary, details and the clarifying question", () => {
    expect(
      answerTextOf({ intent: { type: "answer" }, answer: { summary: "A", details: ["B"] } } as never),
    ).toBe("A\nB");
    expect(answerTextOf(null)).toBe("");
  });
});
