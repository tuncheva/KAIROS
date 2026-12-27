/**
 * `pnpm bootstrap` (scripts/setup.mjs): the rules it writes .env by, checked on
 * the real .env.example, seed and SQL files so the script cannot drift from them.
 *
 * The database steps need a running PostgreSQL and are exercised by the CI
 * `smoke` job, which runs the script on a fresh runner.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_PROVIDER,
  SetupError,
  aiStatus,
  atLeast,
  composeDatabaseUrl,
  demoAccounts,
  fillEnv,
  isComposeDatabaseUrl,
  isLocalDatabaseUrl,
  isPlaceholder,
  parseEnv,
  parseFlags,
  pnpmCommand,
  providerNames,
  searchIndexStatements,
  serializeEnv,
} from "../../scripts/setup.mjs";

const ROOT = path.resolve(__dirname, "../..");
const example = fs.readFileSync(path.join(ROOT, ".env.example"), "utf8");

/** Deterministic stand-in for crypto.randomBytes(32), same lengths. */
const fakeSecret = (encoding: "base64url" | "hex") =>
  encoding === "hex" ? "ab".repeat(32) : "A".repeat(43);

function filled(text: string, options: { dbPort?: number } = {}) {
  const env = parseEnv(text);
  const report = fillEnv(env, { ...options, secret: fakeSecret });
  return { env, report, text: serializeEnv(env) };
}

/** Active (uncommented) assignments only. */
function active(text: string): Map<string, string> {
  return parseEnv(text).values;
}

describe("parseFlags", () => {
  it("defaults to Docker when available, asking questions, seeding", () => {
    expect(parseFlags([])).toMatchObject({ db: "auto", yes: false, check: false, noSeed: false });
    expect(parseFlags([]).dbPort).toBeUndefined();
  });

  it("reads the port and the database mode", () => {
    expect(parseFlags(["--db-port=5433", "--no-docker", "--yes"])).toMatchObject({
      dbPort: 5433,
      db: "local",
      yes: true,
    });
  });

  it("refuses a typo instead of silently doing the default", () => {
    expect(() => parseFlags(["--no-dcoker"])).toThrow(SetupError);
    expect(() => parseFlags(["--db-port=abc"])).toThrow(/port number/);
    expect(() => parseFlags(["--docker", "--no-docker"])).toThrow(SetupError);
  });
});

describe("fillEnv on an empty .env", () => {
  it("generates both secrets and points everything at the local services", () => {
    const { text } = filled("");
    const values = active(text);
    expect(values.get("AUTH_SECRET")).toHaveLength(43);
    expect(values.get("WS_SECRET")).toHaveLength(64);
    expect(values.get("DATABASE_URL")).toBe("postgresql://kairos:kairos@localhost:5432/kairos");
    expect(values.get("TEST_DATABASE_URL")).toBe("postgresql://kairos:kairos@localhost:5432/kairos_test");
    expect(values.get("NEXT_PUBLIC_APP_URL")).toBe("http://localhost:3000");
    expect(values.get("NEXT_PUBLIC_WS_URL")).toBe("http://localhost:3001");
    expect(values.get("WS_INTERNAL_URL")).toBe("http://localhost:3001");
    expect(values.has("KAIROS_DB_PORT")).toBe(false);
  });

  it("uses real randomness by default", () => {
    const a = parseEnv("");
    const b = parseEnv("");
    fillEnv(a);
    fillEnv(b);
    expect(a.values.get("AUTH_SECRET")).not.toBe(b.values.get("AUTH_SECRET"));
    expect(a.values.get("WS_SECRET")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("fillEnv on a copy of .env.example", () => {
  const { text, report } = filled(example);
  const values = active(text);

  it("leaves no public example value active", () => {
    const leftovers = [...values].filter(([, value]) => value && isPlaceholder(value));
    expect(leftovers).toEqual([]);
    expect(values.get("AUTH_SECRET")).toHaveLength(43);
    expect(values.get("WS_SECRET")).toHaveLength(64);
    expect(isLocalDatabaseUrl(values.get("DATABASE_URL")!)).toBe(true);
  });

  it("does not leave a migration URL that would win over DATABASE_URL", () => {
    // drizzle.config.ts reads DATABASE_DIRECT_URL ?? DATABASE_URL.
    const direct = values.get("DATABASE_DIRECT_URL");
    expect(direct === undefined || isLocalDatabaseUrl(direct)).toBe(true);
  });

  it("keeps every comment of the example", () => {
    const comments = (s: string) => s.split(/\r?\n/).filter((l) => l.trim().startsWith("#")).length;
    expect(comments(text)).toBeGreaterThanOrEqual(comments(example));
  });

  it("is idempotent: a second run changes nothing", () => {
    const again = filled(text);
    expect(again.text).toBe(text);
    expect(again.env.dirty).toBe(false);
    expect(report.length).toBeGreaterThan(0);
  });
});

describe("fillEnv keeps what the user set", () => {
  it("never replaces a real value", () => {
    const own = [
      "AUTH_SECRET=my-own-auth-secret-that-is-long-enough-1234",
      "WS_SECRET=my-own-ws-secret-that-is-long-enough-123456",
      "DATABASE_URL=postgresql://me:pw@localhost:5432/mine",
      "NEXT_PUBLIC_WS_URL=http://localhost:4001",
    ].join("\n");
    const values = active(filled(own).text);
    expect(values.get("AUTH_SECRET")).toBe("my-own-auth-secret-that-is-long-enough-1234");
    expect(values.get("DATABASE_URL")).toBe("postgresql://me:pw@localhost:5432/mine");
    expect(values.get("NEXT_PUBLIC_WS_URL")).toBe("http://localhost:4001");
    // The test database is derived from the user's server, not from the Compose one.
    expect(values.get("TEST_DATABASE_URL")).toBe("postgresql://me:pw@localhost:5432/kairos_test");
  });

  it("keeps Windows line endings", () => {
    const { text } = filled("# local\r\nAUTH_SECRET=\r\n");
    expect(text).toContain("\r\n");
    expect(text.replaceAll("\r\n", "")).not.toContain("\n");
  });

  it("empties a copied placeholder key, which would otherwise count as configured", () => {
    const { text } = filled("LLM_PROVIDER=nvidia\nLLM_API_KEY_NVIDIA=nvapi-your-key-here\n");
    const values = active(text);
    expect(values.get("LLM_API_KEY_NVIDIA")).toBe("");
    expect(aiStatus(values).configured).toBe(false);
  });
});

describe("--db-port", () => {
  it("moves the Compose database to the chosen port and tells Compose", () => {
    const first = filled("", { dbPort: 5433 });
    const values = active(first.text);
    expect(values.get("DATABASE_URL")).toBe(composeDatabaseUrl(5433));
    expect(values.get("TEST_DATABASE_URL")).toBe(composeDatabaseUrl(5433, "kairos_test"));
    expect(values.get("KAIROS_DB_PORT")).toBe("5433");

    const back = active(filled(first.text, { dbPort: 5432 }).text);
    expect(back.get("DATABASE_URL")).toBe(composeDatabaseUrl(5432));
    expect(back.get("TEST_DATABASE_URL")).toBe(composeDatabaseUrl(5432, "kairos_test"));
    expect(back.get("KAIROS_DB_PORT")).toBe("5432");
  });

  it("keeps the port of an earlier run when none is given", () => {
    const first = filled("", { dbPort: 5433 }).text;
    expect(active(filled(first).text).get("DATABASE_URL")).toBe(composeDatabaseUrl(5433));
  });

  it("never moves a database the user configured", () => {
    const own = "DATABASE_URL=postgresql://me:pw@localhost:5432/mine\n";
    expect(active(filled(own, { dbPort: 5433 }).text).get("DATABASE_URL")).toBe(
      "postgresql://me:pw@localhost:5432/mine",
    );
  });
});

describe("aiStatus", () => {
  it("reads the key of the selected preset", () => {
    const values = parseEnv("LLM_PROVIDER=gemini\nLLM_API_KEY_GEMINI=abc123\n").values;
    expect(aiStatus(values)).toEqual({ provider: "gemini", keyVar: "LLM_API_KEY_GEMINI", configured: true });
  });

  it("is off without a key", () => {
    expect(aiStatus(parseEnv("LLM_PROVIDER=gemini\nLLM_API_KEY_GEMINI=\n").values).configured).toBe(false);
    expect(aiStatus(parseEnv("").values).configured).toBe(false);
  });
});

describe("facts read from the repository", () => {
  it("offers the default provider, which is one of the presets", () => {
    expect(providerNames()).toContain(DEFAULT_PROVIDER);
  });

  it("finds the five demo accounts and their password in the seed", () => {
    const { password, pin, accounts } = demoAccounts();
    expect(accounts).toHaveLength(5);
    expect(accounts.every((a) => a.email.endsWith("@demo.kairos.local"))).toBe(true);
    expect(password).toBeTruthy();
    expect(pin).toBeTruthy();
  });

  it("splits search-indexes.sql into statements without comments", () => {
    const statements = searchIndexStatements();
    expect(statements.length).toBeGreaterThanOrEqual(8);
    for (const statement of statements) {
      expect(statement).toMatch(/^CREATE /);
      expect(statement).not.toContain("--");
      expect(statement).not.toContain(";");
    }
  });
});

describe("helpers", () => {
  it("knows which databases are on this machine", () => {
    expect(isLocalDatabaseUrl("postgresql://a:b@localhost:5432/x")).toBe(true);
    expect(isLocalDatabaseUrl("postgresql://a:b@127.0.0.1:5432/x")).toBe(true);
    expect(isLocalDatabaseUrl("postgresql://a:b@db.example.com:5432/x")).toBe(false);
    expect(isLocalDatabaseUrl("not a url")).toBe(false);
  });

  it("recognises the Compose database only", () => {
    expect(isComposeDatabaseUrl(composeDatabaseUrl(5433))).toBe(true);
    expect(isComposeDatabaseUrl("postgresql://kairos:secret@localhost:5432/kairos")).toBe(false);
    expect(isComposeDatabaseUrl("postgresql://kairos:kairos@example.com:5432/kairos")).toBe(false);
  });

  it("compares pgvector versions", () => {
    expect(atLeast("0.8.0", "0.7.0")).toBe(true);
    expect(atLeast("0.7", "0.7.0")).toBe(true);
    expect(atLeast("0.6.0", "0.7.0")).toBe(false);
    expect(atLeast("0.10.1", "0.7.0")).toBe(true);
  });

  it("calls pnpm the way it was started, and through a shell only for pnpm.cmd", () => {
    expect(pnpmCommand({ npm_execpath: "/x/pnpm/bin/pnpm.cjs" }, "linux")).toEqual({
      cmd: process.execPath,
      pre: ["/x/pnpm/bin/pnpm.cjs"],
      shell: false,
    });
    expect(pnpmCommand({}, "win32")).toEqual({ cmd: "pnpm.cmd", pre: [], shell: true });
    expect(pnpmCommand({}, "linux")).toEqual({ cmd: "pnpm", pre: [], shell: false });
  });
});
