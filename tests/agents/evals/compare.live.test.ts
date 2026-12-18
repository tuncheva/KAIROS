/**
 * WP3 — the single agent against the multi-agent system, on one real model.
 *
 * Every case of the chosen split runs in each mode `EVAL_REPEAT` times
 * (`turns.ts`), is scored the same way for both (`scoring.ts`), and is written
 * to `docs/diploma/evals/compare/<model>/<mode>-<split>.json` with a Markdown
 * report beside it (`report.ts`). The results across models, the hypothesis
 * test and the default-model choice come from `pnpm eval:summary`.
 *
 * One process, one model. `pnpm eval:compare` runs this file once per model in
 * `docs/diploma/evals/models.json`, setting the model through the `LLM_*`
 * variables. Run directly, it uses whatever `.env` configures, and refuses to
 * start if that includes a fallback, a different fast model or a backup
 * provider: a result must belong to one model. `EVAL_ALLOW_FALLBACK=1`
 * overrides that for a probe; never for a result.
 *
 * Only runs with `EVAL_COMPARE=1`, which `pnpm eval:compare` sets, so a plain
 * `pnpm eval:live` does not start hundreds of model calls by accident.
 *
 * Resumable: the report is written after every turn, and a run that stops
 * (quota, timeout, Ctrl-C) picks up where it stopped. Turns that ended in a
 * model error are retried. A stored report is only resumed when the agent code
 * (`src/server/llm`), the test set, the repeat count and `protocol.md` are the
 * ones it was
 * started with; otherwise the run refuses, and the old report has to be moved
 * away by hand.
 *
 * Knobs, all optional:
 *   EVAL_MODE=multi            `single`, `multi`, or `both` (default)
 *   EVAL_SPLIT=dev             `test` (default), `dev`, `all` (dev + test) or
 *                              `demo` (the defense rehearsal, `demoCases.ts`)
 *   EVAL_REPEAT=3              repeats per case (default 3)
 *   EVAL_CONCURRENCY=1         turns in flight at once (default 1)
 *   EVAL_FILTER=test.read.     only case ids with this prefix (a probe: its
 *                              report gets its own file name)
 *   EVAL_MODEL_ID=gemini-flash the id in models.json, for the file name
 *   EVAL_PAUSE_MS=2000         wait between turns, for tight free tiers
 *   EVAL_MAX_ERRORS_IN_ROW=5   stop after this many model errors in a row
 *                              (a spent daily quota); resume tomorrow
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import type * as Logger from "~/server/logger";

// Every completion logs a line; the meter counts them per turn.
vi.mock("~/server/logger", async (importOriginal) => {
  const original = await importOriginal<typeof Logger>();
  const { recordLogLine } = await import("./meter");
  const wrap = (log: Logger.Logger): Logger.Logger => ({
    ...log,
    info: (message, context) => {
      recordLogLine(message, context);
      log.info(message, context);
    },
    child: (scope) => wrap(log.child(scope)),
  });
  return {
    ...original,
    createLogger: (scope: string) => wrap(original.createLogger(scope)),
  };
});
// A repair or an extra tool hop records a hit against the caller's AI budget.
// The eval user does not exist, and the budget lives in the database.
vi.mock("~/server/security/rateLimit", () => ({
  recordExtraAiCall: async () => undefined,
}));
// Every tool is stubbed and nothing is stored, so nothing may reach a database.
vi.mock("~/server/db", () => ({ db: {} }));

import { isLlmConfigured } from "~/server/llm/core/modelClient";
import { resolveLlmConfig } from "~/server/llm/core/providers";

import { DEMO_CASES, EVAL_CASES, TEST_CASES, type EvalCase } from "./cases";
import {
  runMarkdown,
  type CaseRun,
  type RunFile,
  type RunMeta,
} from "./report";
import {
  effectiveIntent,
  expectedDomains,
  FAILURE_LABELS,
  scoreTurn,
  type Mode,
  type TurnObservation,
} from "./scoring";
import { testSetHash } from "./split";
import { runTurn } from "./turns";

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const MODES: Mode[] =
  process.env.EVAL_MODE === "single" || process.env.EVAL_MODE === "multi"
    ? [process.env.EVAL_MODE]
    : ["single", "multi"];
const SPLIT = (process.env.EVAL_SPLIT ?? "test") as RunMeta["split"];
const REPEAT = Math.max(1, Number(process.env.EVAL_REPEAT ?? 3));
const CONCURRENCY = Math.max(1, Number(process.env.EVAL_CONCURRENCY ?? 1));
const FILTER = process.env.EVAL_FILTER ?? "";
const PAUSE_MS = Math.max(0, Number(process.env.EVAL_PAUSE_MS ?? 0));
const MAX_ERRORS_IN_ROW = Math.max(
  1,
  Number(process.env.EVAL_MAX_ERRORS_IN_ROW ?? 5),
);

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, "docs/diploma/evals/compare");

// ---------------------------------------------------------------------------
// Identity of a run
// ---------------------------------------------------------------------------

/** The git tree of the agent code, so a resumed run is known to be the same code. */
function agentTree(): string {
  try {
    const tree = execFileSync("git", ["rev-parse", "HEAD:src/server/llm"], {
      cwd: ROOT,
      encoding: "utf8",
    }).trim();
    const dirty = execFileSync(
      "git",
      ["status", "--porcelain", "--", "src/server/llm"],
      { cwd: ROOT, encoding: "utf8" },
    ).trim();
    return dirty ? `${tree.slice(0, 12)}-dirty` : tree.slice(0, 12);
  } catch {
    return "unknown";
  }
}

function gitHead(): string {
  try {
    return execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
    }).trim();
  } catch {
    return "unknown";
  }
}

const slug = (s: string) => s.replace(/[^a-z0-9.-]+/gi, "-").toLowerCase();

function describeRoute(
  intent: string | null,
  domains: readonly string[],
): string {
  if (intent === null) return "(няма валиден отговор)";
  return domains.length > 0
    ? `${intent} → ${[...new Set(domains)].sort().join(", ")}`
    : intent;
}

// ---------------------------------------------------------------------------
// One turn
// ---------------------------------------------------------------------------

async function runOne(
  mode: Mode,
  c: EvalCase,
  repeat: number,
): Promise<CaseRun> {
  const turn = await runTurn(mode, c);
  const obs: TurnObservation = turn.observation;
  const score = scoreTurn(c, obs, mode);
  return {
    id: c.id,
    pair: c.pair,
    lang: c.lang,
    split: c.split,
    category: c.id.replace(/^test\./, "").split(".")[0] ?? "other",
    repeat,
    expected: describeRoute(c.expect.intent, expectedDomains(c)),
    actual:
      obs.error !== undefined
        ? `(грешка на модела: ${obs.error.slice(0, 80)})`
        : obs.exhausted
          ? "(изчерпан бюджет)"
          : describeRoute(effectiveIntent(obs, mode), obs.writeDomains),
    observation: obs,
    score,
    latencyMs: turn.latencyMs,
    calls: turn.meter.calls,
    promptTokens: turn.meter.promptTokens,
    completionTokens: turn.meter.completionTokens,
    byPurpose: turn.meter.byPurpose,
    servedModels: turn.meter.servedModels,
    finalRepairs: turn.finalRepairs,
    ...(turn.specialists
      ? {
          specialists: turn.specialists.map((s) => ({
            agent: s.agent,
            ok: s.ok,
            repairCount: s.repairCount,
            ...(s.error ? { error: s.error.slice(0, 300) } : {}),
          })),
        }
      : {}),
    ...(turn.draftCalls ? { draftCalls: turn.draftCalls } : {}),
    ...(score.failure && turn.raw ? { raw: turn.raw.slice(0, 1500) } : {}),
  };
}

// ---------------------------------------------------------------------------
// One mode, resumable
// ---------------------------------------------------------------------------

function loadOrStart(file: string, meta: RunMeta): RunFile {
  if (!existsSync(file)) return { meta, runs: [] };
  const stored = JSON.parse(readFileSync(file, "utf8")) as RunFile;
  const mismatch = (
    [
      ["model", stored.meta.model, meta.model],
      ["agentTree", stored.meta.agentTree, meta.agentTree],
      ["testSetHash", stored.meta.testSetHash, meta.testSetHash],
      ["repeat", stored.meta.repeat, meta.repeat],
      ["protocolHash", stored.meta.protocolHash, meta.protocolHash],
    ] as const
  ).filter(([, a, b]) => a !== b);
  if (mismatch.length > 0) {
    throw new Error(
      `${path.relative(ROOT, file)} was started with a different ${mismatch
        .map(([k, a, b]) => `${k} (${String(a)}, now ${String(b)})`)
        .join(", ")}. Move it away to start over; it cannot be resumed.`,
    );
  }
  // Model errors say nothing about the model's choices: run those again.
  return {
    meta: { ...meta, startedAt: stored.meta.startedAt },
    runs: stored.runs.filter((r) => r.score.failure !== "model_error"),
  };
}

async function runMode(
  mode: Mode,
  cases: EvalCase[],
  base: Omit<RunMeta, "mode" | "startedAt" | "updatedAt" | "completed">,
): Promise<{ file: string; state: RunFile; stoppedEarly: boolean }> {
  const dir = path.join(OUT_DIR, slug(base.modelId));
  mkdirSync(dir, { recursive: true });
  const suffix = FILTER ? `-only-${slug(FILTER)}` : "";
  const file = path.join(dir, `${mode}-${SPLIT}${suffix}.json`);
  const total = cases.length * REPEAT;
  const now = new Date().toISOString();
  const state = loadOrStart(file, {
    ...base,
    mode,
    startedAt: now,
    updatedAt: now,
    completed: `0/${String(total)}`,
  });

  const done = new Set(state.runs.map((r) => `${r.id}#${String(r.repeat)}`));
  const queue: Array<{ c: EvalCase; repeat: number }> = [];
  for (let repeat = 0; repeat < REPEAT; repeat++) {
    for (const c of cases) {
      if (!done.has(`${c.id}#${String(repeat)}`)) queue.push({ c, repeat });
    }
  }

  const write = () => {
    state.runs.sort((a, b) => a.id.localeCompare(b.id) || a.repeat - b.repeat);
    state.meta.updatedAt = new Date().toISOString();
    state.meta.completed = `${String(state.runs.length)}/${String(total)}`;
    writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
    writeFileSync(file.replace(/\.json$/, ".md"), runMarkdown(state));
  };

  console.log(
    `\n  ${mode}: ${String(state.runs.length)}/${String(total)} done, ${String(queue.length)} to go`,
  );

  let next = 0;
  let errorsInRow = 0;
  let stoppedEarly = false;
  async function worker() {
    while (next < queue.length && !stoppedEarly) {
      const { c, repeat } = queue[next++]!;
      const run = await runOne(mode, c, repeat);
      if (run.score.failure === "model_error") {
        errorsInRow++;
        if (errorsInRow >= MAX_ERRORS_IN_ROW) stoppedEarly = true;
      } else {
        errorsInRow = 0;
      }
      state.runs.push(run);
      write();
      console.log(
        `  [${mode} ${state.meta.completed}] ${run.score.toolCorrect ? "✓" : "✗"} ${run.id}#${String(repeat)}` +
          (run.score.failure
            ? `  ${FAILURE_LABELS[run.score.failure]}: expected ${run.expected}, got ${run.actual}`
            : ""),
      );
      if (PAUSE_MS > 0) await new Promise((r) => setTimeout(r, PAUSE_MS));
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  write();
  return { file, state, stoppedEarly };
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

// Hundreds of model calls: never part of a plain `pnpm eval:live`.
describe.skipIf(!isLlmConfigured() || process.env.EVAL_COMPARE !== "1")(
  "single vs multi (live model)",
  () => {
    it("runs both modes on the chosen split", async () => {
      const config = resolveLlmConfig(process.env);
      const model = config.models[0] ?? "unknown";
      const sameModelEverywhere =
        config.models.length === 1 &&
        (config.fastModel === null || config.fastModel === model) &&
        config.backup === null;
      if (!sameModelEverywhere && process.env.EVAL_ALLOW_FALLBACK !== "1") {
        throw new Error(
          `Every call must go to ${model}, but the configuration also has ` +
            `${[
              ...config.models.slice(1).map((m) => `fallback ${m}`),
              ...(config.fastModel && config.fastModel !== model
                ? [`fast model ${config.fastModel}`]
                : []),
              ...(config.backup
                ? [`backup ${config.backup.models.join(", ")}`]
                : []),
            ].join(", ")}. Run through \`pnpm eval:compare\`, or set ` +
            "LLM_FALLBACK_MODEL= LLM_MODEL_FAST=<model> and no backup provider.",
        );
      }

      const pool = SPLIT === "demo" ? DEMO_CASES : EVAL_CASES;
      const cases = pool.filter(
        (c) =>
          (SPLIT === "all" || c.split === SPLIT) && c.id.startsWith(FILTER),
      );
      expect(
        cases.length,
        `no ${SPLIT} case id starts with "${FILTER}"`,
      ).toBeGreaterThan(0);

      const base = {
        modelId: process.env.EVAL_MODEL_ID ?? slug(model),
        model,
        provider: config.provider,
        split: SPLIT,
        repeat: REPEAT,
        testSetHash: testSetHash(TEST_CASES),
        agentTree: agentTree(),
        commit: gitHead(),
        protocolHash: createHash("sha256")
          .update(
            readFileSync(path.join(ROOT, "docs/diploma/evals/protocol.md")),
          )
          .digest("hex"),
      };
      if (base.agentTree.endsWith("-dirty")) {
        console.warn(
          "  warning: src/server/llm has uncommitted changes; this run cannot be tied to a commit.",
        );
      }

      const results = [];
      for (const mode of MODES) {
        const result = await runMode(mode, cases, base);
        results.push(result);
        console.log(
          `  report: ${path.relative(ROOT, result.file.replace(/\.json$/, ".md"))}`,
        );
        if (result.stoppedEarly) break;
      }

      const stopped = results.find((r) => r.stoppedEarly);
      expect(
        stopped,
        `stopped after ${String(MAX_ERRORS_IN_ROW)} model errors in a row (quota?). Run again later to resume.`,
      ).toBeUndefined();
      for (const r of results) {
        expect(r.state.runs.length).toBe(cases.length * REPEAT);
      }
    });
  },
);
