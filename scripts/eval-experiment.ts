/**
 * The MAS-vs-single-agent experiment (docs/diploma/evals/experiment/README.md).
 *
 *   pnpm eval:experiment -- run --dry --pilot                        pipeline check: no network, no key
 *   pnpm eval:experiment -- probe --model gemini-3.1-flash-lite --rpd 500
 *   pnpm eval:experiment -- run --pilot --model <id> --reps 1 --rpd <from AI Studio>
 *   pnpm eval:experiment -- run --model <a> --model <b> --reps 3 --rpd <n> [--run-id 2027-01-10-main]
 *   pnpm eval:experiment -- run --resume 2027-01-10-main
 *   pnpm eval:experiment:report -- 2027-01-10-main [--app]
 *
 * `run` starts one vitest process per model, one after the other, with the
 * model pinned in the environment (spec §6.2): no fallback model, the fast
 * tier (JSON repair) on the same model, no backup provider, no embeddings. The
 * key comes from `.env` through dotenv and is never written anywhere. When the
 * daily quota is reached the run stops cleanly with exit code 75 and says when
 * to `--resume`. After the last model, `report` writes summary.json, report.md
 * and the figures; a dry run also writes the app's copy, with every measured
 * value blanked.
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { blankMeasurements } from "../src/lib/evaluation/summary";
import { writeFigures } from "../tests/agents/experiment/charts";
import { readRecords } from "../tests/agents/experiment/checkpoint";
import {
  APP_SUMMARY_FILE,
  BOOTSTRAP,
  CASES_FILE,
  RAW_FILE,
  STOP_FILE,
  DEFAULT_RPM,
  DEFAULT_TPM,
  FIXTURE_DATA_FILE,
  REPO_ROOT,
  RUNS_DIR,
  readManifest,
  registeredThreshold,
  selectCases,
  sha256File,
  toProcessEnv,
  writeManifest,
  type Manifest,
  type RunKind,
} from "../tests/agents/experiment/config";
import { DRY_MODEL } from "../tests/agents/experiment/dryModel";
import { NOW } from "../tests/agents/experiment/fixture/data";
import { buildSummary, renderReport } from "../tests/agents/experiment/report";
import type { Lang } from "../tests/agents/experiment/cases";
import type { SystemId } from "../tests/agents/experiment/trace";

const EX_TEMPFAIL = 75;
const DRY_RATE = 1_000_000_000;

interface Args {
  command: string;
  positional: string[];
  flags: Map<string, string[]>;
}

function parseArgs(argv: string[]): Args {
  const [command = "help", ...rest] = argv.filter((a) => a !== "--");
  const flags = new Map<string, string[]>();
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const [name, inline] = a.slice(2).split("=", 2) as [string, string | undefined];
    const next = rest[i + 1];
    const value = inline ?? (next !== undefined && !next.startsWith("--") ? (i++, next) : "true");
    flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  return { command, positional, flags };
}

const one = (a: Args, name: string): string | undefined => a.flags.get(name)?.at(-1);
const has = (a: Args, name: string) => a.flags.has(name);
const intFlag = (a: Args, name: string): number | null => {
  const v = one(a, name);
  if (v === undefined) return null;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n) || n <= 0) fail(`--${name} must be a positive integer`);
  return n;
};

function fail(message: string): never {
  console.error(`eval:experiment: ${message}`);
  process.exit(2);
}

function gitCommit(): string | null {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

function vitestVersion(): string | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "node_modules/vitest/package.json"), "utf8")) as { version: string };
    return pkg.version;
  } catch {
    return null;
  }
}

function parseSystems(value: string | undefined): SystemId[] {
  const list = (value ?? "mas,single").split(",").map((s) => (s === "baseline" ? "single" : s));
  for (const s of list) if (s !== "mas" && s !== "single") fail(`unknown system ${s}`);
  return [...new Set(list)] as SystemId[];
}

function parseLangs(value: string | undefined): Lang[] {
  const list = (value ?? "bg,en").split(",");
  for (const l of list) if (l !== "bg" && l !== "en") fail(`unknown language ${l}`);
  return [...new Set(list)] as Lang[];
}

/** The pinned LLM environment of one model's process (spec §6.2). No keys. */
function llmEnv(manifest: Manifest, model: string): Record<string, string> {
  const blank = {
    LLM_FALLBACK_MODEL: "",
    LLM_BACKUP_PROVIDER: "",
    LLM_BACKUP_BASE_URL: "",
    LLM_BACKUP_API_KEY: "",
    LLM_BACKUP_MODEL: "",
    LLM_BACKUP_MODEL_FAST: "",
    LLM_EMBEDDING_MODEL: "",
    LLM_EMBEDDING_BASE_URL: "",
    LLM_EMBEDDING_API_KEY: "",
  };
  if (manifest.dryRun) {
    return {
      ...blank,
      LLM_PROVIDER: "",
      // Never contacted: the dry model answers in place of fetch.
      LLM_BASE_URL: "https://dry-run.invalid/v1",
      LLM_API_KEY: "dry-run-no-key",
      LLM_MODEL: model,
      LLM_MODEL_FAST: model,
    };
  }
  return { ...blank, LLM_PROVIDER: manifest.provider, LLM_MODEL: model, LLM_MODEL_FAST: model };
}

function newManifest(a: Args): Manifest {
  const dry = has(a, "dry");
  const pilot = has(a, "pilot");
  const filter = one(a, "filter") ?? null;
  const kind: RunKind = filter ? "filtered" : pilot ? "pilot" : "main";
  const models = dry ? [DRY_MODEL] : (a.flags.get("model") ?? []);
  if (models.length === 0) fail("--model is required (repeat it for each model); there is no hidden default");
  const reps = intFlag(a, "reps") ?? (dry || pilot ? 1 : 3);
  if (reps % 2 === 0) fail("--reps must be odd (the McNemar majority needs it)");
  const rpd = intFlag(a, "rpd");
  if (!dry && rpd === null) fail("--rpd is required for a live run: read the daily limit of your project in AI Studio");
  const date = new Date().toISOString().slice(0, 10);
  const runId = one(a, "run-id") ?? (dry ? `dry-${date}-${kind}` : `${date}-${kind}`);
  if (!/^[A-Za-z0-9._-]+$/.test(runId)) fail("--run-id may hold letters, digits, dot, dash and underscore only");
  return {
    runId,
    kind,
    dryRun: dry,
    commit: gitCommit(),
    casesSha256: sha256File(CASES_FILE),
    fixtureSha256: sha256File(FIXTURE_DATA_FILE),
    models,
    systems: parseSystems(one(a, "system")),
    reps,
    langs: parseLangs(one(a, "lang")),
    pilot,
    filter,
    seed: runId,
    // The dry model answers at once and has no quota: holding it to the live
    // defaults would only make the pipeline check slow.
    limits: {
      rpm: intFlag(a, "rpm") ?? (dry ? DRY_RATE : DEFAULT_RPM),
      tpm: intFlag(a, "tpm") ?? (dry ? DRY_RATE : DEFAULT_TPM),
      rpd: dry ? null : rpd,
      maxRequests: intFlag(a, "max-requests"),
    },
    provider: dry ? "dry" : (one(a, "provider") ?? "gemini"),
    llmEnv: {},
    versions: { node: process.version, vitest: vitestVersion() },
    fixtureNow: NOW.toISOString(),
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };
}

function runModel(manifest: Manifest, model: string): number {
  const env = {
    ...process.env,
    ...llmEnv(manifest, model),
    ...toProcessEnv({
      runId: manifest.runId,
      model,
      systems: manifest.systems,
      reps: manifest.reps,
      langs: manifest.langs,
      pilot: manifest.pilot,
      filter: manifest.filter,
      dry: manifest.dryRun,
      rpm: manifest.limits.rpm,
      tpm: manifest.limits.tpm,
      rpd: manifest.limits.rpd,
      maxRequests: manifest.limits.maxRequests,
    }),
    // A separate database for the scratch schema, if wanted (e.g. kairos_test).
    ...(process.env.EXP_DATABASE_URL ? { DATABASE_URL: process.env.EXP_DATABASE_URL } : {}),
  };
  console.log(`\n== ${manifest.runId}: ${model} ==`);
  const res = spawnSync("pnpm", ["exec", "dotenv", "-e", ".env", "--", "vitest", "run", "--config", "vitest.experiment.config.ts"], {
    cwd: REPO_ROOT,
    env,
    stdio: "inherit",
  });
  return res.status ?? 1;
}

function stopInfo(runDir: string): { reason: string; resumeAfter?: string } | null {
  const file = path.join(runDir, STOP_FILE);
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as { reason: string; resumeAfter?: string }) : null;
}

function report(runId: string, opts: { app: boolean }): void {
  const runDir = path.join(RUNS_DIR, runId);
  const manifest = readManifest(runDir);
  if (!manifest) fail(`no manifest in ${runDir}`);
  const records = readRecords(path.join(runDir, RAW_FILE));
  const cases = selectCases({ pilot: manifest.pilot, filter: manifest.filter });
  const summary = buildSummary({
    manifest,
    records,
    cases,
    thresholdPp: registeredThreshold(),
    bootstrap: BOOTSTRAP,
    generatedAt: new Date().toISOString(),
  });
  fs.writeFileSync(path.join(runDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  fs.writeFileSync(path.join(runDir, "report.md"), `${renderReport(summary)}\n`);
  const figures = writeFigures(runDir, summary);
  console.log(`report: ${path.relative(REPO_ROOT, runDir)}/{summary.json,report.md,${figures.map((f) => f.file).join(",")}}`);
  if (opts.app) {
    const app = summary.dryRun ? blankMeasurements(summary) : summary;
    fs.mkdirSync(path.dirname(APP_SUMMARY_FILE), { recursive: true });
    fs.writeFileSync(APP_SUMMARY_FILE, `${JSON.stringify(app, null, 2)}\n`);
    console.log(`app copy: ${path.relative(REPO_ROOT, APP_SUMMARY_FILE)}${summary.dryRun ? " (dry run: measurements blanked)" : ""}`);
  }
}

function run(a: Args): void {
  const resume = one(a, "resume");
  let manifest: Manifest;
  if (resume) {
    const existing = readManifest(path.join(RUNS_DIR, resume));
    if (!existing) fail(`no run ${resume} in ${path.relative(REPO_ROOT, RUNS_DIR)}`);
    if (existing.casesSha256 !== sha256File(CASES_FILE)) fail(`cases.ts changed since ${resume} started; a run cannot mix two case sets`);
    if (existing.fixtureSha256 !== sha256File(FIXTURE_DATA_FILE)) fail(`fixture/data.ts changed since ${resume} started`);
    manifest = { ...existing, finishedAt: null };
  } else {
    manifest = newManifest(a);
    if (readManifest(path.join(RUNS_DIR, manifest.runId))) fail(`run ${manifest.runId} exists; use --resume ${manifest.runId} or another --run-id`);
  }
  const runDir = path.join(RUNS_DIR, manifest.runId);
  manifest.llmEnv = Object.fromEntries(
    Object.entries(llmEnv(manifest, "<model>")).filter(([k]) => !k.includes("KEY")),
  );
  writeManifest(runDir, manifest);

  for (const model of manifest.models) {
    const code = runModel(manifest, model);
    const stop = stopInfo(runDir);
    if (stop?.reason === "daily_limit") {
      console.log(`\nDaily quota reached for ${model}. Resume after ${stop.resumeAfter}:\n  pnpm eval:experiment -- run --resume ${manifest.runId}`);
      process.exit(EX_TEMPFAIL);
    }
    if (stop?.reason === "max_requests") {
      console.log(`\n--max-requests reached for ${model}. Resume with: pnpm eval:experiment -- run --resume ${manifest.runId}`);
      process.exit(EX_TEMPFAIL);
    }
    if (stop) {
      console.error(`\nThe run stopped on a gate: ${stop.reason}. The records are kept in ${path.relative(REPO_ROOT, runDir)}/${RAW_FILE}.`);
      process.exit(1);
    }
    if (code !== 0) process.exit(code);
  }
  manifest.finishedAt = new Date().toISOString();
  writeManifest(runDir, manifest);
  report(manifest.runId, { app: manifest.dryRun });
}

function probe(a: Args): void {
  const model = one(a, "model");
  if (!model) fail("probe needs --model");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  // One A1 lookup turn and one specialist (JSON mode), on MAS, in Bulgarian.
  const args = parseArgs([
    "run",
    "--model",
    model,
    "--system",
    "mas",
    "--lang",
    "bg",
    "--reps",
    "1",
    "--filter",
    "read.workload,tasks.reassign",
    "--run-id",
    `probe-${model}-${stamp}`,
    "--rpd",
    one(a, "rpd") ?? fail("probe needs --rpd too: it spends the daily quota"),
    ...(one(a, "provider") ? ["--provider", one(a, "provider")!] : []),
  ]);
  run(args);
}

const args = parseArgs(process.argv.slice(2));
switch (args.command) {
  case "run":
    run(args);
    break;
  case "probe":
    probe(args);
    break;
  case "report": {
    const runId = args.positional[0];
    if (!runId) fail("report needs a run id");
    report(runId, { app: has(args, "app") });
    break;
  }
  default:
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0]);
}
