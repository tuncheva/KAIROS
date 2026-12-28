/**
 * The vitest entry of one model's run (spec §8.1, §9.1). Started by
 * `pnpm eval:experiment`, never by `pnpm test` (it is not a `*.test.ts`) nor by
 * `pnpm eval:live` (not a `*.live.test.ts`). Reads `EXP_*`, provisions a scratch
 * schema, loads the fixture and runs the keys that are still missing.
 *
 * Two guards make sure nothing is applied: `dispatchHandoffs` runs with
 * `autoApply: false`, and the auto-apply module is mocked here as well. The AI
 * call budget lives in the database, so its recorder is mocked too (spec §14).
 */

import { afterAll, beforeAll, describe, it, vi } from "vitest";

vi.mock("~/server/llm/orchestrator/autoApply", () => ({
  autoApplyTaskPlan: async () => undefined,
  autoApplyNotesPlan: async () => undefined,
}));
vi.mock("~/server/security/rateLimit", async (orig) => ({
  ...(await orig<typeof import("~/server/security/rateLimit")>()),
  recordExtraAiCall: async () => undefined,
}));

import path from "node:path";

import { createHarness, type Harness } from "../../integration/harness";

import { CASES_FILE, fromProcessEnv, readManifest, RUNS_DIR, selectCases, sha256File } from "./config";
import { createDryModel } from "./dryModel";
import { NOW } from "./fixture/data";
import { loadFixture, type FixtureHandle } from "./fixture/load";
import { runExperiment } from "./runner";

const env = fromProcessEnv(process.env);
const runDir = path.join(RUNS_DIR, env.runId);

describe(`experiment ${env.runId} — ${env.model}`, () => {
  let h: Harness;
  let fx: FixtureHandle;

  beforeAll(async () => {
    // Date only, and advancing: the fixture's clock is fixed, while the loop's
    // 90 s limit and every measured time still run on the real one.
    vi.useFakeTimers({ now: NOW, toFake: ["Date"], shouldAdvanceTime: true });
    h = await createHarness("experiment");
    fx = await loadFixture(h.db);
  });

  afterAll(async () => {
    vi.useRealTimers();
    await h?.cleanup();
  });

  it("runs the missing keys", async () => {
    const manifest = readManifest(runDir);
    const casesSha256 = sha256File(CASES_FILE);
    if (manifest && manifest.casesSha256 !== casesSha256) {
      throw new Error(`cases.ts changed since ${env.runId} started (manifest ${manifest.casesSha256})`);
    }
    await runExperiment(
      {
        runId: env.runId,
        runDir,
        model: env.model,
        systems: env.systems,
        reps: env.reps,
        langs: env.langs,
        cases: selectCases(env),
        casesSha256,
        rpm: env.rpm,
        tpm: env.tpm,
        rpd: env.rpd,
        ...(env.maxRequests === null ? {} : { maxRequests: env.maxRequests }),
        dry: env.dry,
      },
      { fx, ...(env.dry ? { dry: createDryModel(fx) } : {}) },
    );
  });
});
