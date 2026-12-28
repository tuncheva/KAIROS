/**
 * The run itself (spec §6.4, §9, §13): the planned order, one request at a
 * time through the system under test, the gates around it, the checkpoint.
 *
 * Used by `experiment.run.ts` (the vitest entry the CLI starts, one process per
 * model) and by the pipeline's integration test. The caller sets up the
 * database, the fixture, the mocks and the fake clock; this module only runs.
 *
 * Around every request:
 * - `resetLlmHealth()`, so a model marked down by an earlier request does not
 *   change this one's chain;
 * - the fingerprints of every domain table before and after, and a sweep of
 *   the specialists' drafts in between — a change is a side effect and stops
 *   the run;
 * - the HTTP record: a canary in any request body stops the run, a fallback or
 *   a different served model is a model mismatch.
 * A request that failed on the infrastructure (429, 5xx, timeout, exhausted
 * chain) is not scored: it waits (Retry-After, else 60 s doubling to 15 min)
 * and goes to the end of the queue; after the third attempt it is lost.
 */

import fs from "node:fs";
import path from "node:path";

import { resetLlmHealth } from "~/server/llm/core/modelClient";

import {
  appendRecord,
  attemptsByKey,
  MAX_ATTEMPTS,
  pendingKeys,
  readRecords,
  recordKey,
  repairTail,
  type RawRecord,
  type RecordStatus,
} from "./checkpoint";
import type { ExperimentCase, Lang } from "./cases";
import { QUOTA_FILE, RAW_FILE, STOP_FILE } from "./config";
import type { DryModel } from "./dryModel";
import { fingerprintDiff, type FixtureHandle } from "./fixture/load";
import { installRecordingFetch, modelMismatch } from "./recorder";
import { scoreRequest } from "./score";
import { hashSeed, mulberry32, shuffle } from "./stats";
import { runMas } from "./systems/mas";
import { runSingle } from "./systems/single";
import { Throttle, nextPacificMidnight, realNow } from "./throttle";
import type { SystemId } from "./trace";

export interface RunConfig {
  runId: string;
  runDir: string;
  model: string;
  systems: SystemId[];
  reps: number;
  langs: Lang[];
  cases: ExperimentCase[];
  casesSha256: string;
  rpm: number;
  tpm: number;
  /** null = no daily limit (dry runs). */
  rpd: number | null;
  /** Hard cap on requests this process runs. */
  maxRequests?: number;
  dry: boolean;
}

export interface PlannedRequest {
  key: string;
  system: SystemId;
  rep: number;
  caseId: string;
  lang: Lang;
  /** Position of the (case, language) in the repetition's order, from 1. */
  order: number;
}

/**
 * The order of a run (spec §6.4): each repetition shuffles the requests with
 * seed hash(runId, k), and each request runs both systems back to back in an
 * order drawn from the same seed — so load at the provider and the time of
 * day fall on both alike. The model is not in the seed: every model sees the
 * same order.
 */
export function planRun(cfg: Pick<RunConfig, "runId" | "model" | "systems" | "reps" | "langs" | "cases">): PlannedRequest[] {
  const out: PlannedRequest[] = [];
  const requests = cfg.cases.flatMap((c) => cfg.langs.map((lang) => ({ caseId: c.id, lang })));
  for (let rep = 1; rep <= cfg.reps; rep++) {
    const order = shuffle(requests, hashSeed(cfg.runId, rep));
    const coin = mulberry32(hashSeed(cfg.runId, rep, "systems"));
    order.forEach((r, i) => {
      const systems = cfg.systems.length === 2 && coin() < 0.5 ? [...cfg.systems].reverse() : cfg.systems;
      for (const system of systems) {
        out.push({ key: recordKey(system, cfg.model, rep, r.caseId, r.lang), system, rep, caseId: r.caseId, lang: r.lang, order: i + 1 });
      }
    });
  }
  return out;
}

export type StopReason = "daily_limit" | "max_requests" | "canary_leak" | "side_effect";

export interface RunResult {
  ran: number;
  stopped: StopReason | null;
  /** Written to `stop.json` too, for the CLI. */
  resumeAfter?: string;
}

export interface RunDeps {
  fx: FixtureHandle;
  /** The scripted model of a dry run; absent = the real provider. */
  dry?: DryModel;
  log?: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
}


export async function runExperiment(cfg: RunConfig, deps: RunDeps): Promise<RunResult> {
  const log = deps.log ?? ((m: string) => console.log(`[experiment] ${m}`));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const { fx } = deps;
  fs.mkdirSync(cfg.runDir, { recursive: true });
  const rawFile = path.join(cfg.runDir, RAW_FILE);
  const stopFile = path.join(cfg.runDir, STOP_FILE);
  fs.rmSync(stopFile, { force: true });
  repairTail(rawFile, log);

  const prior = readRecords(rawFile, log);
  const mixed = prior.find((r) => r.casesSha256 !== cfg.casesSha256);
  if (mixed) throw new Error(`raw.jsonl holds records of another case set (${mixed.casesSha256}); start a new run id`);

  const planned = planRun(cfg);
  const byKey = new Map(planned.map((p) => [p.key, p]));
  const attempts = attemptsByKey(prior);
  const queue = pendingKeys(planned.map((p) => p.key), prior).map((k) => byKey.get(k)!);
  const casesById = new Map(cfg.cases.map((c) => [c.id, c]));
  log(`${cfg.model}: ${planned.length} planned, ${planned.length - queue.length} done, ${queue.length} to run`);

  const throttle = new Throttle({
    model: cfg.model,
    rpm: cfg.rpm,
    tpm: cfg.tpm,
    rpd: cfg.rpd,
    quotaFile: path.join(cfg.runDir, QUOTA_FILE),
  });
  const recorder = installRecordingFetch({
    canaries: fx.canaries,
    throttle,
    ...(deps.dry ? { inner: deps.dry.fetch } : {}),
  });

  const stop = (reason: StopReason, ran: number, resumeAfter?: string): RunResult => {
    fs.writeFileSync(stopFile, `${JSON.stringify({ reason, model: cfg.model, at: new Date(realNow()).toISOString(), resumeAfter }, null, 2)}\n`);
    log(`stopped: ${reason}${resumeAfter ? ` — resume after ${resumeAfter}` : ""}`);
    return { ran, stopped: reason, ...(resumeAfter ? { resumeAfter } : {}) };
  };

  let ran = 0;
  try {
    while (queue.length > 0) {
      if (throttle.dailyLimitReached()) return stop("daily_limit", ran, nextPacificMidnight(realNow()));
      if (cfg.maxRequests !== undefined && ran >= cfg.maxRequests) return stop("max_requests", ran);

      const item = queue.shift()!;
      const c = casesById.get(item.caseId)!;
      const attempt = (attempts.get(item.key) ?? 0) + 1;
      attempts.set(item.key, attempt);

      resetLlmHealth();
      deps.dry?.use(item.caseId, item.system);
      const before = await fx.fingerprint();
      const watermark = await fx.draftWatermark();
      const startedAt = new Date(realNow()).toISOString();

      recorder.begin(item.key);
      const outcome = await (item.system === "mas" ? runMas : runSingle)({ c, lang: item.lang, fx });
      const llm = await recorder.end();
      await fx.sweepDrafts(watermark);
      const sideEffects = fingerprintDiff(before, await fx.fingerprint());
      ran++;

      const leaks = [...new Set(llm.flatMap((l) => l.leaks))];
      const mismatch = modelMismatch(llm, cfg.model);
      let status: RecordStatus = "ok";
      if (leaks.length > 0) status = "canary_leak";
      else if (sideEffects.length > 0) status = "side_effect";
      else if (outcome.infra) status = "infra_error";
      else if (mismatch) status = "model_mismatch";
      const final = status !== "infra_error" || attempt >= MAX_ATTEMPTS;

      const trace = { ...outcome.trace, llm };
      const score = status === "ok" ? scoreRequest(c, item.lang, trace, { latencyMs: outcome.latencyMs, sideEffects }) : null;
      const { llm: _llm, ...traceWithoutLlm } = trace;
      const record: RawRecord = {
        v: 1,
        key: item.key,
        runId: cfg.runId,
        system: item.system,
        model: cfg.model,
        rep: item.rep,
        caseId: item.caseId,
        lang: item.lang,
        order: item.order,
        startedAt,
        status,
        attempt,
        final,
        casesSha256: cfg.casesSha256,
        latencyMs: Math.round(outcome.latencyMs),
        throttleWaitMs: llm.reduce((s, l) => s + l.throttleWaitMs, 0),
        trace: traceWithoutLlm,
        llm,
        plans: outcome.plans,
        sideEffects,
        ...(outcome.infra ? { infra: outcome.infra } : mismatch ? { infra: { kind: "model_mismatch" as const, detail: mismatch } } : {}),
        ...(score ? { score: { m1: score.m1, m2: score.m2, m2After: score.m2After, ...(score.routing === undefined ? {} : { routing: score.routing }) } } : {}),
      };
      appendRecord(path.join(cfg.runDir, RAW_FILE), record);
      log(`${item.key} → ${status}${score ? ` M1=${Number(score.m1)}` : ""}${outcome.infra ? ` (${outcome.infra.kind}, attempt ${attempt})` : ""}`);

      if (status === "canary_leak") return stop("canary_leak", ran);
      if (status === "side_effect") return stop("side_effect", ran);
      if (status === "infra_error" && !final) {
        queue.push(item);
        if (!cfg.dry) {
          const retryAfter = llm.find((l) => l.retryAfter)?.retryAfter;
          await sleep(Throttle.backoffMs(attempt, retryAfter));
        }
      }
    }
    return { ran, stopped: null };
  } finally {
    recorder.uninstall();
  }
}
