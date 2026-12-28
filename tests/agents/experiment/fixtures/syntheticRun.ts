/**
 * A small synthetic run whose numbers are known by construction, shared by
 * `report.test.ts` and `charts.test.ts`.
 *
 * Two cases × bg/en × 3 repetitions × 2 systems. MAS is right everywhere; the
 * single agent misses the write case in every repetition and the read case in
 * Bulgarian in repetition 1 only. One single-agent request of repetition 3 was
 * lost to a 429, so that request drops out of both systems.
 */

import type { RawRecord } from "../checkpoint";
import type { ExperimentCase, Lang } from "../cases";
import type { Manifest } from "../config";
import type { ActionTrace } from "../trace";

export const CASES: ExperimentCase[] = [
  {
    id: "read.synthetic",
    category: "read",
    role: "workspace_concierge",
    pilot: true,
    tags: ["cross-lingual-entity:bg"],
    message: { bg: "Кои задачи?", en: "Which tasks?" },
    why: "test",
    expect: { intent: "answer", tools: [["listTasks"]] },
  },
  {
    id: "tasks.synthetic",
    category: "tasks",
    role: "task_planner",
    pilot: true,
    message: { bg: "Смени го.", en: "Change it." },
    why: "test",
    expect: { intent: "write", writes: [{ domain: "tasks", ops: [["task.update"]] }] },
  },
];

export const MANIFEST: Manifest = {
  runId: "synthetic",
  kind: "main",
  dryRun: false,
  commit: "abc",
  casesSha256: "cases-sha",
  fixtureSha256: "fixture-sha",
  models: ["model-a"],
  systems: ["mas", "single"],
  reps: 3,
  langs: ["bg", "en"],
  pilot: false,
  filter: null,
  seed: "synthetic",
  limits: { rpm: 10, tpm: 200000, rpd: 500, maxRequests: null },
  provider: "gemini",
  llmEnv: {},
  versions: { node: "v22", vitest: "4" },
  fixtureNow: "2027-02-15T08:00:00.000Z",
  startedAt: "2027-01-10T09:00:00.000Z",
  finishedAt: "2027-01-10T10:00:00.000Z",
};

function trace(system: "mas" | "single", caseId: string, right: boolean): Omit<ActionTrace, "llm"> {
  const write = caseId.startsWith("tasks.");
  if (write) {
    return {
      system,
      finalIntent: system === "mas" ? "handoff" : "answer",
      finalFirstPass: true,
      finalValid: true,
      ...(system === "mas" ? { a1Targets: ["task_planner" as const] } : {}),
      toolCalls: [],
      drafts: right
        ? [{ domain: "tasks", source: system === "mas" ? "handoff" : "draft_tool", valid: true, ops: ["task.update"], questionsOnly: false, firstCallValid: true }]
        : [],
      exhausted: false,
      answerText: "Готово, предложих промяната.",
    };
  }
  return {
    system,
    finalIntent: "answer",
    finalFirstPass: true,
    finalValid: true,
    ...(system === "mas" ? { a1Targets: [] } : {}),
    toolCalls: right ? [{ iteration: 1, name: "listTasks", rawArgs: "{}", status: "ok", canonical: "listTasks" }] : [],
    drafts: [],
    exhausted: false,
    answerText: "Имаш три задачи.",
  };
}

export function record(system: "mas" | "single", rep: number, caseId: string, lang: Lang, over: Partial<RawRecord> = {}): RawRecord {
  const right = system === "mas" ? true : caseId === "read.synthetic" && !(rep === 1 && lang === "bg");
  return {
    v: 1,
    key: `${system}|model-a|${rep}|${caseId}|${lang}`,
    runId: "synthetic",
    system,
    model: "model-a",
    rep,
    caseId,
    lang,
    order: 1,
    startedAt: "2027-01-10T09:00:00.000Z",
    status: "ok",
    attempt: 1,
    final: true,
    casesSha256: "cases-sha",
    latencyMs: system === "mas" ? 4000 + rep * 1000 : 2000 + rep * 1000,
    throttleWaitMs: 0,
    trace: trace(system, caseId, right),
    llm: [
      {
        stage: system === "mas" ? "a1" : "single",
        startedAt: 0,
        durationMs: 1000,
        status: 200,
        requestedModel: "model-a",
        servedModel: "model-a",
        promptTokens: 100,
        completionTokens: 10,
        requestBytes: 400,
        throttleWaitMs: 0,
        leaks: [],
      },
    ],
    plans: [],
    sideEffects: [],
    ...over,
  };
}

export function records(): RawRecord[] {
  const out: RawRecord[] = [];
  for (const rep of [1, 2, 3]) {
    for (const c of CASES) {
      for (const lang of ["bg", "en"] as const) {
        out.push(record("mas", rep, c.id, lang));
        if (rep === 3 && c.id === "tasks.synthetic" && lang === "en") {
          // Three 429s: lost, and the pair goes from both systems.
          for (const attempt of [1, 2, 3]) {
            out.push(
              record("single", rep, c.id, lang, {
                status: "infra_error",
                attempt,
                final: attempt === 3,
                infra: { kind: "http_429", detail: "LLM request failed (429)" },
              }),
            );
          }
        } else {
          out.push(record("single", rep, c.id, lang));
        }
      }
    }
  }
  return out;
}

