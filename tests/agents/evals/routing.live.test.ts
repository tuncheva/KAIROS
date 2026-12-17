/**
 * F-1 — the routing eval, against the real model.
 *
 * `routing.test.ts` replays hand-written responses, so it proves the schema and
 * the dispatch and scores 100% by construction. This file sends the same golden
 * set to the configured model and measures what the model actually does:
 *
 * - **Routing accuracy** — intent and target agents both correct. The headline.
 * - **First-pass schema validity** — output the schema accepts *without* a
 *   repair call. The gap between this and final validity is the repair rate,
 *   and every repair is an extra billed completion.
 * - **Tool selection** — for cases that name the tools a correct answer needs,
 *   whether the model called them. Offline this could not be checked at all.
 * - **Tool argument validity** — share of tool calls whose arguments passed the
 *   tool's Zod input schema.
 * - **Latency and tokens** per case, p50 and p95.
 *
 * It runs `runA1Turn`, the same function the product runs — same system prompt,
 * same message order, same tool loop, same parser. Only the tools are stubbed:
 * they answer from the sample workspace in `data/workspace.json` (see
 * `workspace.ts`), so a result depends on the model and the prompt and not on
 * whatever the dev database holds today.
 *
 * Not part of `pnpm test`: it costs one to several model calls per case. Run it
 * with `pnpm eval:live`. Each run writes a JSON and a Markdown report to
 * `docs/diploma/evals/`, named by date and model, so runs can be compared.
 *
 * Knobs, all optional:
 *   EVAL_REPEAT=3          run every case N times, to measure consistency
 *   EVAL_SPLIT=test        only the frozen test set (or `dev`); unset runs both
 *   EVAL_FILTER=tasks.     only cases whose id starts with this
 *   EVAL_CONCURRENCY=2     cases in flight at once (free tiers rate-limit hard)
 *   EVAL_MIN_ROUTING=0.85  fail the run below this routing accuracy
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

// A repair or an extra tool hop records a hit against the caller's AI budget.
// The eval user does not exist, and the budget lives in the database.
vi.mock("~/server/security/rateLimit", () => ({
  recordExtraAiCall: async () => undefined,
}));
// Every tool is stubbed below, so nothing may reach a real connection.
vi.mock("~/server/db", () => ({ db: {} }));

import { resolveLlmConfig } from "~/server/llm/core/providers";
import { isLlmConfigured } from "~/server/llm/core/modelClient";
import { runA1Turn } from "~/server/llm/orchestrator/a1Concierge";

import { EVAL_CASES, type EvalCase, type TargetAgent } from "./cases";
import { a1ContextPack, EVAL_USER_ID, FAKE_CTX, stubA1Registry } from "./workspace";

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const REPEAT = Math.max(1, Number(process.env.EVAL_REPEAT ?? 1));
const FILTER = process.env.EVAL_FILTER ?? "";
const CONCURRENCY = Math.max(1, Number(process.env.EVAL_CONCURRENCY ?? 1));
const MIN_ROUTING = Number(process.env.EVAL_MIN_ROUTING ?? 0.85);

/** `dev`, `test`, or unset for both. The thesis result is the `test` run. */
const SPLIT = process.env.EVAL_SPLIT ?? "";

// ---------------------------------------------------------------------------
// One run of one case
// ---------------------------------------------------------------------------

interface CaseRun {
  id: string;
  category: string;
  lang: EvalCase["lang"];
  split: EvalCase["split"];
  nonEnglish: boolean;
  routed: boolean;
  schemaFirstPass: boolean;
  schemaFinal: boolean;
  /** `null` when the case names no required tools. */
  toolsOk: boolean | null;
  toolCalls: number;
  toolCallsValid: number;
  latencyMs: number;
  totalTokens: number;
  expected: string;
  actual: string;
  error?: string;
  /** The model's final text, kept only for misrouted runs so they can be read. */
  raw?: string;
}

function describeRoute(intent: string, agents: readonly string[]): string {
  return agents.length > 0 ? `${intent} → ${[...agents].sort().join(", ")}` : intent;
}

async function runCase(testCase: EvalCase): Promise<CaseRun> {
  const calls: string[] = [];
  const expectedAgents: readonly TargetAgent[] = testCase.expect.agents ?? [];
  const base = {
    id: testCase.id,
    // Test ids carry a `test.` prefix; the category is the part after it.
    category: testCase.id.replace(/^test\./, "").split(".")[0] ?? "other",
    lang: testCase.lang,
    split: testCase.split,
    nonEnglish: testCase.lang !== "en",
    expected: describeRoute(testCase.expect.intent, expectedAgents),
  };

  const startedAt = Date.now();
  try {
    const { loop, parsed } = await runA1Turn({
      ctx: FAKE_CTX,
      userId: EVAL_USER_ID,
      // A Bulgarian user's saved interface language is Bulgarian.
      contextPack: a1ContextPack({
        scopedProjectId: testCase.live?.scopedProjectId,
        locale: testCase.lang === "bg" ? "bg" : "en",
      }),
      message: testCase.message,
      conversationHistory: testCase.live?.history,
      registry: stubA1Registry(calls),
    });
    const latencyMs = Date.now() - startedAt;

    const required = testCase.expect.toolsUsed;
    const forbidden = testCase.expect.toolsForbidden;
    const toolsOk =
      required === undefined && forbidden === undefined
        ? null
        : (required ?? []).every((t) => calls.includes(t)) && !(forbidden ?? []).some((t) => calls.includes(t));
    const toolCallsValid = loop.toolCallsMade.filter((c) => c.ok).length;
    const common = {
      ...base,
      toolsOk,
      toolCalls: loop.toolCallsMade.length,
      toolCallsValid,
      latencyMs,
      totalTokens: loop.usage.totalTokens,
    };

    if (!parsed?.success) {
      return {
        ...common,
        routed: false,
        schemaFirstPass: false,
        schemaFinal: false,
        actual: parsed === null ? "(tool budget exhausted)" : "(invalid output)",
        error: parsed === null ? "tool budget exhausted" : parsed.error,
        raw: loop.content,
      };
    }

    const out = parsed.data;
    const agents = out.intent.type === "handoff" ? out.handoffs.map((h) => h.targetAgent) : [];
    const routed =
      out.intent.type === testCase.expect.intent &&
      [...agents].sort().join(",") === [...expectedAgents].sort().join(",");

    return {
      ...common,
      routed,
      schemaFirstPass: parsed.repairCount === 0,
      schemaFinal: true,
      actual: describeRoute(out.intent.type, agents),
      ...(routed ? {} : { raw: loop.content }),
    };
  } catch (err) {
    return {
      ...base,
      routed: false,
      schemaFirstPass: false,
      schemaFinal: false,
      toolsOk: testCase.expect.toolsUsed || testCase.expect.toolsForbidden ? false : null,
      toolCalls: 0,
      toolCallsValid: 0,
      latencyMs: Date.now() - startedAt,
      totalTokens: 0,
      actual: "(model error)",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function runAll(
  cases: EvalCase[],
  onProgress: (runs: CaseRun[]) => void,
): Promise<CaseRun[]> {
  const queue = Array.from({ length: REPEAT }, () => cases).flat();
  const results: CaseRun[] = [];
  let next = 0;
  let done = 0;

  async function worker() {
    while (next < queue.length) {
      const testCase = queue[next++]!;
      const run = await runCase(testCase);
      results.push(run);
      done++;
      // Written after every case, not once at the end: a slow free tier can
      // outlast the test timeout, and a run that dies at 40/55 should still
      // leave its 40 results behind.
      onProgress(results);
      console.log(
        `  [${String(done)}/${String(queue.length)}] ${run.routed ? "✓" : "✗"} ${run.id}` +
          (run.routed ? "" : `  expected ${run.expected}, got ${run.actual}`),
      );
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return results;
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

function rate(runs: CaseRun[], pick: (r: CaseRun) => boolean | null): { hit: number; of: number; pct: number } {
  const scored = runs.filter((r) => pick(r) !== null);
  const hit = scored.filter((r) => pick(r) === true).length;
  return { hit, of: scored.length, pct: scored.length ? hit / scored.length : 0 };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

function summarize(runs: CaseRun[]) {
  const toolCalls = runs.reduce((n, r) => n + r.toolCalls, 0);
  const toolCallsValid = runs.reduce((n, r) => n + r.toolCallsValid, 0);
  const latencies = runs.map((r) => r.latencyMs);

  const categories = [...new Set(runs.map((r) => r.category))].sort();
  const byCategory = Object.fromEntries(
    categories.map((c) => [c, rate(runs.filter((r) => r.category === c), (r) => r.routed)]),
  );

  // A case is consistent when every repeat routed it correctly. Only
  // meaningful with EVAL_REPEAT > 1.
  const ids = [...new Set(runs.map((r) => r.id))];
  const consistent = ids.filter((id) => runs.filter((r) => r.id === id).every((r) => r.routed)).length;

  return {
    routing: rate(runs, (r) => r.routed),
    schemaFirstPass: rate(runs, (r) => r.schemaFirstPass),
    schemaFinal: rate(runs, (r) => r.schemaFinal),
    toolSelection: rate(runs, (r) => r.toolsOk),
    toolArgValidity: { hit: toolCallsValid, of: toolCalls, pct: toolCalls ? toolCallsValid / toolCalls : 0 },
    english: rate(runs.filter((r) => !r.nonEnglish), (r) => r.routed),
    bulgarian: rate(runs.filter((r) => r.lang === "bg"), (r) => r.routed),
    toolSelectionEnglish: rate(runs.filter((r) => r.lang === "en"), (r) => r.toolsOk),
    toolSelectionBulgarian: rate(runs.filter((r) => r.lang === "bg"), (r) => r.toolsOk),
    nonEnglish: rate(runs.filter((r) => r.nonEnglish), (r) => r.routed),
    byCategory,
    consistency: { hit: consistent, of: ids.length, pct: ids.length ? consistent / ids.length : 0 },
    latencyMs: { p50: percentile(latencies, 50), p95: percentile(latencies, 95) },
    avgTokens: runs.length ? Math.round(runs.reduce((n, r) => n + r.totalTokens, 0) / runs.length) : 0,
    errors: runs.filter((r) => r.actual === "(model error)").length,
  };
}

const pct = (r: { hit: number; of: number; pct: number }) =>
  `${(r.pct * 100).toFixed(1)}% (${String(r.hit)}/${String(r.of)})`;

function markdownReport(meta: Record<string, unknown>, s: ReturnType<typeof summarize>, runs: CaseRun[]): string {
  const failures = runs.filter((r) => !r.routed);
  return [
    `# A1 routing eval — ${String(meta.date)}`,
    "",
    `Model chain: \`${String(meta.models)}\` · cases: ${String(meta.cases)} · repeats: ${String(meta.repeat)}${SPLIT ? ` · split: \`${SPLIT}\`` : ""}${FILTER ? ` · filter: \`${FILTER}\`` : ""}`,
    "",
    "| Metric | Result |",
    "|---|---|",
    `| Routing accuracy | ${pct(s.routing)} |`,
    `| Schema validity, first pass | ${pct(s.schemaFirstPass)} |`,
    `| Schema validity, after repair | ${pct(s.schemaFinal)} |`,
    `| Tool selection | ${pct(s.toolSelection)} |`,
    `| Tool argument validity | ${pct(s.toolArgValidity)} |`,
    `| Routing, English | ${pct(s.english)} |`,
    `| Routing, Bulgarian | ${pct(s.bulgarian)} |`,
    `| Routing, not English (Bulgarian and others) | ${pct(s.nonEnglish)} |`,
    `| Tool selection, English / Bulgarian | ${pct(s.toolSelectionEnglish)} / ${pct(s.toolSelectionBulgarian)} |`,
    ...(REPEAT > 1 ? [`| Consistent across repeats | ${pct(s.consistency)} |`] : []),
    `| Latency p50 / p95 | ${String(s.latencyMs.p50)} ms / ${String(s.latencyMs.p95)} ms |`,
    `| Tokens per case (avg) | ${String(s.avgTokens)} |`,
    `| Model errors | ${String(s.errors)} |`,
    "",
    "## By category",
    "",
    "| Category | Routing |",
    "|---|---|",
    ...Object.entries(s.byCategory).map(([c, r]) => `| ${c} | ${pct(r)} |`),
    "",
    "## Misrouted",
    "",
    ...(failures.length === 0
      ? ["None."]
      : [
          "| Case | Expected | Got |",
          "|---|---|---|",
          ...failures.map((f) => `| \`${f.id}\` | ${f.expected} | ${f.actual}${f.error ? ` — ${f.error.slice(0, 80)}` : ""} |`),
        ]),
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

describe.skipIf(!isLlmConfigured())("A1 routing eval (live model)", () => {
  it("routes the golden set correctly", async () => {
    const cases = EVAL_CASES.filter((c) => c.id.startsWith(FILTER) && (SPLIT === "" || c.split === SPLIT));
    expect(cases.length, `no ${SPLIT || "dev or test"} case id starts with "${FILTER}"`).toBeGreaterThan(0);

    const models = resolveLlmConfig(process.env).models.join(" → ");
    const date = new Date().toISOString().slice(0, 10);

    const dir = path.resolve(process.cwd(), "docs/diploma/evals");
    mkdirSync(dir, { recursive: true });
    const slug = (resolveLlmConfig(process.env).models[0] ?? "model").replace(/[^a-z0-9.-]+/gi, "-");
    // A filtered run is a probe, not a result: it must not overwrite the full
    // report for the same day and model.
    const suffix =
      (SPLIT ? `-${SPLIT}` : "") + (FILTER ? `-only-${FILTER.replace(/[^a-z0-9-]+/gi, "-")}` : "");
    const base = path.join(dir, `a1-routing-${date}-${slug}${suffix}`);
    const write = (runs: CaseRun[]) => {
      const summary = summarize(runs);
      const total = cases.length * REPEAT;
      const meta = {
        date,
        models,
        cases: cases.length,
        repeat: REPEAT,
        split: SPLIT || null,
        filter: FILTER || null,
        completed: `${String(runs.length)}/${String(total)}`,
      };
      writeFileSync(`${base}.json`, JSON.stringify({ meta, summary, runs }, null, 2));
      const md = markdownReport(meta, summary, runs);
      writeFileSync(
        `${base}.md`,
        runs.length === total ? md : `${md}\n_Incomplete: ${meta.completed} runs finished._\n`,
      );
      return summary;
    };

    const runs = await runAll(cases, write);
    const summary = write(runs);

    console.log(
      `\n  live eval: routing ${pct(summary.routing)} · schema first pass ${pct(summary.schemaFirstPass)}` +
        ` · tools ${pct(summary.toolSelection)} · p50 ${String(summary.latencyMs.p50)} ms` +
        `\n  report: ${path.relative(process.cwd(), base)}.md`,
    );

    expect(summary.routing.pct).toBeGreaterThanOrEqual(MIN_ROUTING);
  });
});
