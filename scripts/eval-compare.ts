/**
 * Runs the single-vs-multi comparison once per model, then writes the summary.
 *
 * Each model gets its own `vitest` process with the `LLM_*` variables set to
 * that model alone: no fallback, the same model for the fast tier, no backup
 * provider, and the provider's own key (`LLM_API_KEY_<PROVIDER>` in `.env`),
 * never the shared `LLM_API_KEY`, so one provider's key is never sent to
 * another. Everything else in `.env` is read as usual.
 *
 * Run: pnpm eval:compare
 *   EVAL_MODELS=gemini-3.8-flash,kimi-k3   only these ids from models.json
 *   EVAL_SPLIT, EVAL_REPEAT, EVAL_MODE …   passed through; see
 *                                          tests/agents/evals/compare.live.test.ts
 *
 * A run that stops (quota, Ctrl-C) resumes from its report the next time.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

interface ModelSpec {
  id: string;
  label: string;
  provider: string;
  model: string;
  personalDataAllowed: boolean;
}

const root = process.cwd();
const { models } = JSON.parse(
  readFileSync(path.join(root, "docs/diploma/evals/models.json"), "utf8"),
) as { models: ModelSpec[] };

const only = (process.env.EVAL_MODELS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const unknown = only.filter((id) => !models.some((m) => m.id === id));
if (unknown.length > 0) {
  console.error(`Unknown model id(s) in EVAL_MODELS: ${unknown.join(", ")}`);
  process.exit(2);
}
const selected = only.length
  ? models.filter((m) => only.includes(m.id))
  : models;

/** Whether a variable has a value, in the environment or in .env. Never reads the value out. */
function hasValue(name: string): boolean {
  if (process.env[name]?.trim()) return true;
  const envFile = path.join(root, ".env");
  if (!existsSync(envFile)) return false;
  return readFileSync(envFile, "utf8")
    .split(/\r?\n/)
    .some((line) => new RegExp(`^\\s*${name}\\s*=\\s*\\S`).test(line));
}

const outcome: Array<{ id: string; status: string }> = [];

for (const m of selected) {
  const keyVar = `LLM_API_KEY_${m.provider.toUpperCase()}`;
  if (!hasValue(keyVar)) {
    console.error(`\n✗ ${m.id}: ${keyVar} is not set in .env; skipped.`);
    outcome.push({ id: m.id, status: `skipped: no ${keyVar}` });
    continue;
  }
  console.log(`\n▶ ${m.id} (${m.provider}: ${m.model})`);
  const result = spawnSync(
    "pnpm",
    [
      "exec",
      "dotenv",
      "-e",
      ".env",
      "--",
      "vitest",
      "run",
      "--config",
      "vitest.eval.config.ts",
      "tests/agents/evals/compare.live.test.ts",
    ],
    {
      cwd: root,
      stdio: "inherit",
      env: {
        ...process.env,
        // Set, even when empty: dotenv does not override a variable that
        // exists, so these win over whatever .env configures.
        LLM_PROVIDER: m.provider,
        LLM_MODEL: m.model,
        LLM_MODEL_FAST: m.model,
        LLM_FALLBACK_MODEL: "",
        LLM_BASE_URL: "",
        LLM_API_KEY: "",
        LLM_BACKUP_PROVIDER: "",
        LLM_BACKUP_BASE_URL: "",
        LLM_BACKUP_API_KEY: "",
        LLM_BACKUP_MODEL: "",
        LLM_BACKUP_MODEL_FAST: "",
        EVAL_MODEL_ID: m.id,
        EVAL_COMPARE: "1",
        LOG_LEVEL: process.env.LOG_LEVEL ?? "warn",
      },
    },
  );
  outcome.push({
    id: m.id,
    status:
      result.status === 0 ? "complete" : "incomplete (run again to resume)",
  });
}

console.log("\nModels:");
for (const o of outcome) console.log(`  ${o.id}: ${o.status}`);

spawnSync("pnpm", ["exec", "tsx", "scripts/eval-summary.ts"], {
  cwd: root,
  stdio: "inherit",
  env: process.env,
});
