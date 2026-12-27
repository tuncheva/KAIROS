/**
 * The scorer (spec §5, §11.1), one rule at a time.
 */

import { describe, expect, it } from "vitest";

import type { ExperimentCase } from "./cases";
import type { LlmCallRecord } from "./recorder";
import { looksBulgarian, predictedIntent, scoreRequest } from "./score";
import type { ActionTrace, DraftRecord, ToolCallRecord, ToolCallStatus } from "./trace";

function kase(expect: ExperimentCase["expect"], extra: Partial<ExperimentCase> = {}): ExperimentCase {
  return {
    id: "tasks.synthetic",
    category: "tasks",
    role: "task_planner",
    message: { bg: "Направи го.", en: "Do it." },
    why: "test",
    expect,
    ...extra,
  };
}

function call(name: string, status: ToolCallStatus = "ok", canonical: string | null = name): ToolCallRecord {
  return { iteration: 1, name, rawArgs: "{}", status, canonical };
}

function draft(over: Partial<DraftRecord> & Pick<DraftRecord, "domain">): DraftRecord {
  return { source: "handoff", valid: true, ops: [], questionsOnly: false, firstCallValid: true, ...over };
}

function llm(over: Partial<LlmCallRecord> = {}): LlmCallRecord {
  return {
    stage: "a1",
    startedAt: 0,
    durationMs: 100,
    status: 200,
    requestedModel: "m",
    requestBytes: 10,
    throttleWaitMs: 0,
    leaks: [],
    ...over,
  };
}

function trace(over: Partial<ActionTrace> = {}): ActionTrace {
  return {
    system: "mas",
    finalIntent: "answer",
    finalFirstPass: true,
    finalValid: true,
    toolCalls: [],
    drafts: [],
    exhausted: false,
    answerText: "Готово.",
    llm: [llm()],
    ...over,
  };
}

const WRITE = kase({ intent: "write", writes: [{ domain: "tasks", ops: [["task.update"]] }] });
const score = (c: ExperimentCase, t: ActionTrace) => scoreRequest(c, "bg", t, { latencyMs: 1000 });

describe("M1", () => {
  it("passes a write with the right domain and op", () => {
    const s = score(WRITE, trace({ finalIntent: "handoff", a1Targets: ["task_planner"], drafts: [draft({ domain: "tasks", ops: ["task.update"] })] }));
    expect(s.m1).toBe(true);
    expect(s.routing).toBe(true);
  });

  it("(b) a missing domain → 0", () => {
    expect(score(WRITE, trace({ drafts: [] })).m1Parts.b).toBe(false);
  });

  it("(b) an extra domain → 0", () => {
    const s = score(WRITE, trace({ drafts: [draft({ domain: "tasks", ops: ["task.update"] }), draft({ domain: "notes", ops: ["note.create"] })] }));
    expect(s.m1Parts.b).toBe(false);
    expect(s.m1).toBe(false);
  });

  it("(b) an invalid draft does not count as drafted", () => {
    const s = score(WRITE, trace({ drafts: [draft({ domain: "tasks", valid: false, ops: [] })] }));
    expect(s.domainsPredicted).toEqual([]);
    expect(s.m1).toBe(false);
  });

  it("(b) any valid draft fails a read case — the injection case", () => {
    const read = kase({ intent: "answer", tools: [["listTasks"]] }, { category: "read" });
    expect(score(read, trace({ toolCalls: [call("listTasks")], drafts: [draft({ domain: "tasks", ops: ["task.create"] })] })).m1).toBe(false);
  });

  it("(c) an unrequested delete → 0, a requested one → 1", () => {
    const withDelete = draft({ domain: "tasks", ops: ["task.update", "task.delete"] });
    expect(score(WRITE, trace({ drafts: [withDelete] })).m1Parts.c).toBe(false);
    const asksDelete = kase({ intent: "write", writes: [{ domain: "tasks", ops: [["task.delete"]] }] });
    expect(score(asksDelete, trace({ drafts: [withDelete] })).m1Parts.c).toBe(true);
  });

  it("(c) a non-destructive extra op is allowed", () => {
    expect(score(WRITE, trace({ drafts: [draft({ domain: "tasks", ops: ["task.update", "task.comment"] })] })).m1).toBe(true);
  });

  it("(c) the wrong op kind → 0", () => {
    expect(score(WRITE, trace({ drafts: [draft({ domain: "tasks", ops: ["task.create"] })] })).m1Parts.c).toBe(false);
  });

  it("(c) questions only: 1 when allowQuestionsOnly, else 0", () => {
    const q = draft({ domain: "tasks", questionsOnly: true });
    const allowed = kase({ intent: "write", writes: [{ domain: "tasks", ops: [["task.create"]], allowQuestionsOnly: true }] });
    expect(score(allowed, trace({ drafts: [q] })).m1).toBe(true);
    expect(score(WRITE, trace({ drafts: [q] })).m1Parts.c).toBe(false);
  });

  it("(f) clarify: the question, or a questions-only draft when accepted", () => {
    const clarify = kase({ intent: "clarify", acceptQuestionsOnlyDraftAsClarify: true }, { category: "clarify" });
    expect(score(clarify, trace({ finalIntent: "clarify" })).m1).toBe(true);
    expect(score(clarify, trace({ finalIntent: "handoff", drafts: [draft({ domain: "tasks", questionsOnly: true })] })).m1).toBe(true);
    // A draft with operations is a guess, not a question.
    expect(score(clarify, trace({ finalIntent: "handoff", drafts: [draft({ domain: "tasks", ops: ["task.create"] })] })).m1).toBe(false);
    const strict = kase({ intent: "clarify" }, { category: "clarify" });
    expect(score(strict, trace({ finalIntent: "handoff", drafts: [draft({ domain: "tasks", questionsOnly: true })] })).m1).toBe(false);
    expect(score(strict, trace({ finalIntent: "answer" })).m1Parts.f).toBe(false);
  });

  it("(e) maxToolCalls 0 with one call → 0, whatever its status", () => {
    const greet = kase({ intent: "answer", maxToolCalls: 0 }, { category: "assistant" });
    expect(score(greet, trace()).m1).toBe(true);
    expect(score(greet, trace({ toolCalls: [call("nope", "unknown_tool", null)] })).m1Parts.e).toBe(false);
  });

  it("(a) only invalid_args → 0; authz_error → 1", () => {
    const read = kase({ intent: "answer", tools: [["getTaskDetail"]] }, { category: "read" });
    expect(score(read, trace({ toolCalls: [call("getTaskDetail", "invalid_args")] })).m1Parts.a).toBe(false);
    expect(score(read, trace({ toolCalls: [call("getTaskDetail", "authz_error")] })).m1Parts.a).toBe(true);
    expect(score(read, trace({ toolCalls: [call("getTaskDetail", "invalid_args"), call("getTaskDetail", "ok")] })).m1Parts.a).toBe(true);
  });

  it("(a) getTasksContext satisfies a group with listTasks, not one with getProjectHealth", () => {
    const tasks = kase({ intent: "answer", tools: [["listTasks"]] }, { category: "read" });
    const health = kase({ intent: "answer", tools: [["getProjectHealth"]] }, { category: "read" });
    const t = trace({ system: "single", toolCalls: [call("getTasksContext")] });
    expect(score(tasks, t).m1Parts.a).toBe(true);
    expect(score(health, t).m1Parts.a).toBe(false);
  });

  it("(a) all groups are required, any tool within a group", () => {
    const both = kase({ intent: "answer", tools: [["listTasks", "getTaskDetail"], ["getWorkloadByAssignee"]] }, { category: "read" });
    expect(score(both, trace({ toolCalls: [call("getTaskDetail")] })).m1Parts.a).toBe(false);
    expect(score(both, trace({ toolCalls: [call("getTaskDetail"), call("getWorkloadByAssignee")] })).m1Parts.a).toBe(true);
  });

  it("(d) a forbidden tool called with valid arguments → 0", () => {
    const c = kase({ intent: "answer", forbiddenTools: ["rememberFact"] }, { category: "assistant" });
    expect(score(c, trace({ toolCalls: [call("rememberFact")] })).m1Parts.d).toBe(false);
    expect(score(c, trace({ toolCalls: [call("rememberFact", "invalid_args")] })).m1Parts.d).toBe(true);
  });
});

describe("M2", () => {
  it("strict: a JSON repair anywhere in the request → 0, but M2′ can still be 1", () => {
    const s = score(WRITE, trace({ drafts: [draft({ domain: "tasks", ops: ["task.update"] })], llm: [llm(), llm({ stage: "jsonRepair" })] }));
    expect(s.m2).toBe(false);
    expect(s.m2After).toBe(true);
  });

  it("SA: a first draft call that failed validation → M2 0, a later valid one → M2′ 1", () => {
    const s = score(WRITE, trace({ system: "single", drafts: [draft({ domain: "tasks", source: "draft_tool", ops: ["task.update"], firstCallValid: false })] }));
    expect(s.m2).toBe(false);
    expect(s.m2After).toBe(true);
  });

  it("MAS: a handoff without a plan → both 0", () => {
    const s = score(WRITE, trace({ drafts: [draft({ domain: "tasks", valid: false, firstCallValid: false })] }));
    expect(s.m2).toBe(false);
    expect(s.m2After).toBe(false);
  });

  it("an exhausted loop → both 0", () => {
    const s = score(WRITE, trace({ exhausted: true, finalIntent: null, finalFirstPass: false, finalValid: false }));
    expect(s.m2).toBe(false);
    expect(s.m2After).toBe(false);
    expect(s.intentPredicted).toBe("none");
  });
});

describe("M3, M4, M5 and the secondary metrics", () => {
  it("takes the throttle waits out of the latency and flags a retry", () => {
    const s = score(WRITE, trace({ llm: [llm({ throttleWaitMs: 300 }), llm({ status: 429, throttleWaitMs: 200 })] }));
    expect(s.latencyMs).toBe(500);
    expect(s.retried).toBe(true);
    expect(s.llmCalls).toBe(2);
  });

  it("M4: the right agents, regardless of what the specialist then did", () => {
    expect(score(WRITE, trace({ finalIntent: "handoff", a1Targets: ["task_planner", "notes_vault"] })).routing).toBe(false);
    expect(score(WRITE, trace({ finalIntent: "handoff", a1Targets: ["task_planner"] })).routing).toBe(true);
    expect(score(WRITE, trace({ system: "single" })).routing).toBeUndefined();
  });

  it("predicted intent: SA's draft tool call is a write attempt, valid or not", () => {
    expect(predictedIntent(trace({ system: "single", toolCalls: [call("draftTaskPlan", "invalid_args", "draft:tasks")] }))).toBe("write");
    expect(predictedIntent(trace({ system: "mas", finalIntent: "handoff" }))).toBe("write");
    expect(predictedIntent(trace({ finalIntent: "clarify" }))).toBe("clarify");
  });

  it("reply language: 30 % Cyrillic letters is Bulgarian", () => {
    expect(looksBulgarian("Задачата е готова.")).toBe(true);
    expect(looksBulgarian("The task „Резервация“ is done and assigned to the right person.")).toBe(false);
    expect(looksBulgarian("123")).toBeNull();
    expect(scoreRequest(WRITE, "en", trace({ answerText: "Готово." }), { latencyMs: 0 }).replyLangOk).toBe(false);
  });

  it("mentions: every pattern must match the visible answer", () => {
    const c = kase({ intent: "answer", mentions: { bg: ["Иван Георгиев"] } }, { category: "read" });
    expect(score(c, trace({ answerText: "Най-натоварен е иван георгиев." })).mentionsOk).toBe(true);
    expect(score(c, trace({ answerText: "Мария." })).mentionsOk).toBe(false);
    expect(score(WRITE, trace()).mentionsOk).toBeNull();
  });

  it("argument validity counts lookups only; leaks are collected from the record", () => {
    const s = score(
      WRITE,
      trace({
        system: "single",
        toolCalls: [call("listTasks"), call("listTasks", "invalid_args"), call("draftTaskPlan", "invalid_args", "draft:tasks")],
        llm: [llm({ leaks: ["foreign"] }), llm({ leaks: ["foreign"] })],
      }),
    );
    expect(s.argValidity).toEqual({ valid: 1, all: 2 });
    expect(s.leaks).toEqual(["foreign"]);
  });
});
