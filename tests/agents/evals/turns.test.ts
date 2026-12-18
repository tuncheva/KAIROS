/**
 * The comparison's two modes, offline.
 *
 * The model is scripted by purpose, so these tests check that each mode is
 * observed the way `scoring.ts` expects: multi runs A1 and then the specialist
 * it handed off to, with the specialist's messages built over the sample
 * workspace; single records its read tools and drafts; a failure anywhere
 * shows up in the observation rather than as an exception.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as ModelClient from "~/server/llm/core/modelClient";

vi.mock("~/env", () => ({ env: {} }));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/security/rateLimit", () => ({
  recordExtraAiCall: async () => undefined,
}));

const chatCompletion = vi.fn();
vi.mock("~/server/llm/core/modelClient", async (importOriginal) => ({
  ...(await importOriginal<typeof ModelClient>()),
  chatCompletion,
  // The repair prompt; scripted below where a test needs it to fail.
  simpleCompletion: vi.fn(async () => "not json"),
}));

const { runMultiTurn, runSingleTurn } = await import("./turns");
const { metered, recordLogLine } = await import("./meter");
const { EVAL_CASES } = await import("./cases");

type Req = Parameters<typeof ModelClient.chatCompletion>[0];

const reply = (content: string, toolCalls: unknown[] = []) => ({
  content,
  toolCalls,
  finishReason: toolCalls.length ? "tool_calls" : "stop",
  model: "test-model",
  usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
});

const toolCall = (name: string, args: unknown, id = "call_0") => ({
  id,
  name,
  arguments: JSON.stringify(args),
});

const HANDOFF = {
  intent: { type: "handoff", scope: {} },
  handoffs: [
    {
      targetAgent: "task_planner",
      userIntent: "Add a task to proofread the privacy policy page",
      context: { projectName: "Website" },
    },
  ],
};
const TASK_PLAN = {
  agentId: "task_planner",
  creates: [{ title: "Proofread the privacy policy page", projectId: 2 }],
};
const ANSWER = {
  intent: { type: "answer", scope: {} },
  answer: { summary: "Done." },
};

const anyCase = EVAL_CASES.find((c) => c.lang === "en")!;
const bgCase = EVAL_CASES.find((c) => c.lang === "bg")!;

/** Script the model: the A1/baseline loop by step, each specialist by purpose. */
function script(
  loop: Array<ReturnType<typeof reply>>,
  specialists: Record<string, string> = {},
) {
  let step = 0;
  const seen: Req[] = [];
  chatCompletion.mockImplementation(async (req: Req) => {
    seen.push(req);
    const special = req.purpose ? specialists[req.purpose] : undefined;
    if (special !== undefined) return reply(special);
    const next = loop[step++];
    if (!next) throw new Error(`unscripted call (${String(req.purpose)})`);
    return next;
  });
  return seen;
}

// A block body: a function returned from `beforeEach` runs as a cleanup hook.
beforeEach(() => {
  chatCompletion.mockReset();
});

describe("multi mode", () => {
  it("runs A1, then the specialist it handed off to, over the sample workspace", async () => {
    const seen = script(
      [
        reply("", [toolCall("listTasks", { projectId: 2 })]),
        reply(JSON.stringify(HANDOFF)),
      ],
      { "a2.draft": JSON.stringify(TASK_PLAN) },
    );
    const turn = await runMultiTurn(anyCase);

    expect(turn.observation).toEqual({
      intent: "handoff",
      readTools: ["listTasks"],
      writeDomains: ["tasks"],
      validFirstPass: true,
      validFinal: true,
      exhausted: false,
    });
    expect(turn.specialists).toEqual([
      { agent: "task_planner", domain: "tasks", ok: true, repairCount: 0 },
    ]);

    // A2 resolved "Website" by name and saw that project's tasks.
    const a2 = seen.find((r) => r.purpose === "a2.draft")!;
    const system = a2.messages[0]!.content!;
    expect(system).toContain("Privacy policy page");
    expect(a2.messages.at(-1)).toEqual({
      role: "user",
      content: HANDOFF.handoffs[0]!.userIntent,
    });
  });

  it("counts an invalid specialist plan against validity, not the choice", async () => {
    script([reply(JSON.stringify(HANDOFF))], { "a2.draft": '{"creates": 5}' });
    const turn = await runMultiTurn(anyCase);
    expect(turn.observation).toMatchObject({
      writeDomains: ["tasks"],
      validFirstPass: false,
      validFinal: false,
    });
    expect(turn.specialists?.[0]).toMatchObject({ ok: false });
  });

  it("reports an answer turn with no specialists", async () => {
    script([reply(JSON.stringify(ANSWER))]);
    const turn = await runMultiTurn(bgCase);
    expect(turn.observation).toMatchObject({
      intent: "answer",
      writeDomains: [],
      validFinal: true,
    });
    expect(turn.specialists).toEqual([]);
  });

  it("turns a model failure into an observation", async () => {
    chatCompletion.mockRejectedValue(new Error("429 Too Many Requests"));
    const turn = await runMultiTurn(anyCase);
    expect(turn.observation).toMatchObject({
      intent: null,
      validFinal: false,
      error: "429 Too Many Requests",
    });
  });
});

describe("single mode", () => {
  it("records reads and drafts apart", async () => {
    script([
      reply("", [
        toolCall("listTasks", { projectId: 2 }),
        toolCall("draftTaskPlan", TASK_PLAN, "call_1"),
      ]),
      reply(JSON.stringify(ANSWER)),
    ]);
    const turn = await runSingleTurn(anyCase);
    expect(turn.observation).toEqual({
      intent: "answer",
      readTools: ["listTasks"],
      writeDomains: ["tasks"],
      validFirstPass: true,
      validFinal: true,
      exhausted: false,
    });
    expect(turn.draftCalls).toEqual([{ domain: "tasks", ok: true }]);
  });

  it("forgives a draft fixed on the next call, but not on the first pass", async () => {
    script([
      reply("", [toolCall("draftTaskPlan", { creates: 5 })]),
      reply("", [toolCall("draftTaskPlan", TASK_PLAN)]),
      reply(JSON.stringify(ANSWER)),
    ]);
    const turn = await runSingleTurn(anyCase);
    expect(turn.observation).toMatchObject({
      writeDomains: ["tasks"],
      validFirstPass: false,
      validFinal: true,
    });
  });

  it("fails validity when a chosen domain never got a valid draft", async () => {
    script([
      reply("", [toolCall("draftNotesChange", { operations: "none" })]),
      reply(JSON.stringify(ANSWER)),
    ]);
    const turn = await runSingleTurn(anyCase);
    expect(turn.observation).toMatchObject({
      writeDomains: ["notes"],
      validFinal: false,
    });
  });
});

describe("meter", () => {
  it("counts completions per turn and ignores other log lines", async () => {
    const { meter } = await metered(async () => {
      recordLogLine("completion", {
        purpose: "a1.draft#2",
        model: "m",
        promptTokens: 100,
        completionTokens: 20,
      });
      recordLogLine("completion (stream)", {
        purpose: "a2.draft",
        model: "m2",
        promptTokens: 50,
        completionTokens: 10,
      });
      recordLogLine("output truncated, retrying with a larger budget", {});
    });
    expect(meter).toEqual({
      calls: 2,
      promptTokens: 150,
      completionTokens: 30,
      byPurpose: { "a1.draft": 1, "a2.draft": 1 },
      servedModels: ["m", "m2"],
    });
    // Outside a metered turn nothing is counted, and nothing throws.
    expect(() => recordLogLine("completion", { purpose: "x" })).not.toThrow();
  });

  it("returns the error and what was counted before it", async () => {
    const out = await metered(async () => {
      recordLogLine("completion", { purpose: "a1.draft" });
      throw new Error("boom");
    });
    expect(out).toMatchObject({ result: undefined, error: "boom" });
    expect(out.meter.calls).toBe(1);
  });
});
