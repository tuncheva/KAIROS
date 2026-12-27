/**
 * `.env.example` and `src/env.js` together: a copied example must not boot with
 * secrets anyone can read in the public repository, and every variable the app
 * declares is documented in the example (and the other way round).
 *
 * `src/env.js` validates when it is imported, and only outside a browser, so
 * each case imports it in a child Node process with exactly the given variables.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { parseEnv } from "../../scripts/setup.mjs";

const root = path.resolve(__dirname, "../..");
const exampleText = fs.readFileSync(path.join(root, ".env.example"), "utf8");
const example = parseEnv(exampleText).values;
const envSource = fs.readFileSync(path.join(root, "src/env.js"), "utf8");

const GOOD = {
  AUTH_SECRET: "a".repeat(43),
  WS_SECRET: "b".repeat(64),
  DATABASE_URL: "postgresql://kairos:kairos@localhost:5432/kairos",
};

/** Imports src/env.js with only `vars` (plus PATH) in the environment. */
function loadEnv(vars: Record<string, string>): { ok: boolean; output: string } {
  const url = new URL(`file://${path.join(root, "src/env.js")}`).href;
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", ...vars };
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(url)});`], {
    cwd: root,
    env: env as NodeJS.ProcessEnv,
    encoding: "utf8",
  });
  return { ok: res.status === 0, output: `${res.stdout}${res.stderr}` };
}

describe("a copied .env.example", () => {
  it("ships no secret value", () => {
    expect(example.get("AUTH_SECRET")).toBe("");
    expect(example.get("WS_SECRET")).toBe("");
  });

  it("does not boot until the secrets are generated", () => {
    const { ok, output } = loadEnv(Object.fromEntries(example));
    expect(ok).toBe(false);
    expect(output).toMatch(/AUTH_SECRET/);
    expect(output).toMatch(/WS_SECRET/);
  });

  it("boots once they are, with the example's local database", () => {
    const vars = Object.fromEntries(example);
    const { ok, output } = loadEnv({ ...vars, AUTH_SECRET: GOOD.AUTH_SECRET, WS_SECRET: GOOD.WS_SECRET });
    expect(output).toBe("");
    expect(ok).toBe(true);
  });
});

describe("src/env.js", () => {
  it.each([
    ["AUTH_SECRET", "your-secret-key-here-min-32-characters-long"],
    ["WS_SECRET", "change-me-to-a-random-string-at-least-32-chars"],
  ])("refuses the old public example %s", (key, value) => {
    const { ok, output } = loadEnv({ ...GOOD, [key]: value });
    expect(ok).toBe(false);
    expect(output).toContain("public example value");
    expect(output).toContain(key);
  });

  it("accepts real secrets", () => {
    expect(loadEnv(GOOD).ok).toBe(true);
  });

  it("refuses a migration URL still holding the Supabase placeholders", () => {
    const { ok, output } = loadEnv({
      ...GOOD,
      DATABASE_DIRECT_URL: "postgresql://postgres.<ref>:<password>@aws-1-<region>.pooler.supabase.com:5432/postgres",
    });
    expect(ok).toBe(false);
    expect(output).toMatch(/DATABASE_DIRECT_URL/);
  });
});

/** Variables in the example that the app never reads, and who does. */
const NOT_READ_BY_THE_APP: Record<string, string> = {
  TEST_DATABASE_URL: "tests/integration/harness.ts",
  KAIROS_DB_PORT: "docker-compose.yml",
  WS_PORT: "ws-server/index.ts",
};
/** Declared in the app, deliberately not in the example. */
const NOT_IN_THE_EXAMPLE = new Set(["NODE_ENV"]);

describe(".env.example documents the app's variables", () => {
  const runtime = envSource.slice(envSource.indexOf("runtimeEnv"));
  const declared = new Set([...runtime.matchAll(/^\s+([A-Z][A-Z0-9_]+):\s*process\.env\./gm)].map((m) => m[1]!));
  // A variable line, active or commented out: `KEY=value` with nothing after the
  // value, so prose such as "# KEY=true sends …" does not count.
  const variableLines = [...exampleText.matchAll(/^#?\s?([A-Z][A-Z0-9_]+)=\S*$/gm)].map((m) => m[1]!);
  const documented = new Set(variableLines);

  it("lists every variable src/env.js declares", () => {
    const missing = [...declared].filter((k) => !documented.has(k) && !NOT_IN_THE_EXAMPLE.has(k));
    expect(missing).toEqual([]);
  });

  it("declares in src/env.js every variable it lists, unless another program reads it", () => {
    const undeclared = [...documented].filter((k) => !declared.has(k) && !(k in NOT_READ_BY_THE_APP));
    expect(undeclared).toEqual([]);
  });

  it("names each variable once", () => {
    const twice = variableLines.filter((k, i) => variableLines.indexOf(k) !== i);
    // The Supabase block repeats the two database URLs as commented alternatives.
    expect(twice.filter((k) => !["DATABASE_URL", "DATABASE_DIRECT_URL"].includes(k))).toEqual([]);
  });
});
