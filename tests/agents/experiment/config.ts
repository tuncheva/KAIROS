/**
 * What the CLI and the vitest entry share: where runs live, the manifest, the
 * case selection and the `EXP_*` variables one model's process reads.
 * No server imports, so `scripts/eval-experiment.ts` can load it under tsx.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

import { EXPERIMENT_CASES, type ExperimentCase, type Lang } from "./cases";
import type { SystemId } from "./trace";

export const REPO_ROOT = path.resolve(HERE, "../../..");
export const RUNS_DIR = path.join(REPO_ROOT, "docs/diploma/evals/experiment");
export const PREREGISTRATION_FILE = path.join(RUNS_DIR, "preregistration.md");
export const APP_SUMMARY_FILE = path.join(REPO_ROOT, "src/data/evaluation/summary.json");
export const CASES_FILE = path.join(HERE, "cases.ts");
export const FIXTURE_DATA_FILE = path.join(HERE, "fixture/data.ts");

export const RAW_FILE = "raw.jsonl";
export const QUOTA_FILE = "quota.json";
export const STOP_FILE = "stop.json";

/** Spec §13.1: conservative client defaults; RPD has none and is required for a live run. */
export const DEFAULT_RPM = 10;
export const DEFAULT_TPM = 200_000;
/** Spec §7.3. */
export const BOOTSTRAP = { resamples: 10_000, seed: 20261226 } as const;

export function sha256File(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

export type RunKind = "main" | "pilot" | "filtered";

export interface Manifest {
  runId: string;
  kind: RunKind;
  dryRun: boolean;
  commit: string | null;
  casesSha256: string;
  fixtureSha256: string;
  models: string[];
  systems: SystemId[];
  reps: number;
  langs: Lang[];
  pilot: boolean;
  filter: string | null;
  seed: string;
  limits: { rpm: number; tpm: number; rpd: number | null; maxRequests: number | null };
  provider: string;
  /** LLM_* names and the non-secret values the process was pinned with. */
  llmEnv: Record<string, string>;
  versions: { node: string; vitest: string | null };
  fixtureNow: string;
  startedAt: string;
  finishedAt: string | null;
}

export function manifestPath(runDir: string): string {
  return path.join(runDir, "manifest.json");
}

export function readManifest(runDir: string): Manifest | null {
  const file = manifestPath(runDir);
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as Manifest) : null;
}

export function writeManifest(runDir: string, manifest: Manifest): void {
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(manifestPath(runDir), `${JSON.stringify(manifest, null, 2)}\n`);
}

/** The cases of a run: the pilot subset, the ids starting with one of a probe's comma-separated prefixes, or all. */
export function selectCases(opts: { pilot: boolean; filter: string | null }, cases = EXPERIMENT_CASES): ExperimentCase[] {
  const prefixes = opts.filter ? opts.filter.split(",").map((p) => p.trim()).filter(Boolean) : [];
  return cases.filter((c) => (!opts.pilot || c.pilot) && (prefixes.length === 0 || prefixes.some((p) => c.id.startsWith(p))));
}

/** One model's process, as the CLI starts it. */
export interface ProcessEnv {
  runId: string;
  model: string;
  systems: SystemId[];
  reps: number;
  langs: Lang[];
  pilot: boolean;
  filter: string | null;
  dry: boolean;
  rpm: number;
  tpm: number;
  rpd: number | null;
  maxRequests: number | null;
}

export function toProcessEnv(p: ProcessEnv): Record<string, string> {
  return {
    EXP_RUN_ID: p.runId,
    EXP_MODEL: p.model,
    EXP_SYSTEMS: p.systems.join(","),
    EXP_REPS: String(p.reps),
    EXP_LANGS: p.langs.join(","),
    EXP_PILOT: p.pilot ? "1" : "",
    EXP_FILTER: p.filter ?? "",
    EXP_DRY: p.dry ? "1" : "",
    EXP_RPM: String(p.rpm),
    EXP_TPM: String(p.tpm),
    EXP_RPD: p.rpd === null ? "" : String(p.rpd),
    EXP_MAX_REQUESTS: p.maxRequests === null ? "" : String(p.maxRequests),
  };
}

/** An unset or empty variable is absent (toProcessEnv writes "" for null). */
const nonEmpty = (v: string | undefined): string | null => (v === undefined || v === "" ? null : v);

export function fromProcessEnv(env: NodeJS.ProcessEnv): ProcessEnv {
  const need = (name: string): string => {
    const v = env[name];
    if (!v) throw new Error(`${name} is not set — start the run with pnpm eval:experiment`);
    return v;
  };
  const int = (v: string | undefined): number | null => (v ? Number.parseInt(v, 10) : null);
  return {
    runId: need("EXP_RUN_ID"),
    model: need("EXP_MODEL"),
    systems: need("EXP_SYSTEMS").split(",") as SystemId[],
    reps: int(env.EXP_REPS) ?? 1,
    langs: (nonEmpty(env.EXP_LANGS) ?? "bg,en").split(",") as Lang[],
    pilot: env.EXP_PILOT === "1",
    filter: nonEmpty(env.EXP_FILTER),
    dry: env.EXP_DRY === "1",
    rpm: int(env.EXP_RPM) ?? DEFAULT_RPM,
    tpm: int(env.EXP_TPM) ?? DEFAULT_TPM,
    rpd: int(env.EXP_RPD),
    maxRequests: int(env.EXP_MAX_REQUESTS),
  };
}

/** X from the committed preregistration: a line `X = <n> п.п.`; null while it is blank. */
export function registeredThreshold(file = PREREGISTRATION_FILE): number | null {
  if (!fs.existsSync(file)) return null;
  const m = /^\s*[-*]?\s*\*{0,2}X\*{0,2}\s*=\s*(\d+)\s*п\.п\./m.exec(fs.readFileSync(file, "utf8"));
  return m ? Number.parseInt(m[1]!, 10) : null;
}
