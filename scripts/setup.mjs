#!/usr/bin/env node
/**
 * First-run setup for a fresh clone of KAIROS, on Windows, macOS and Linux:
 *
 *   corepack enable && pnpm install && pnpm bootstrap
 *
 * Named `bootstrap` because `pnpm setup` and `pnpm init` are pnpm's own
 * commands and win over a script of the same name.
 *
 * Afterwards the only thing the machine may still lack is the AI provider key.
 *
 *  1. Checks Node (>= 22.18: `pnpm dev` runs server.ts with Node's own type
 *     stripping), installs the dependencies if they are missing and loads the
 *     argon2 binding that password sign-in needs.
 *  2. Writes .env: generates AUTH_SECRET and WS_SECRET, fills the local
 *     addresses and asks for the AI key (Enter skips). A value that is already
 *     set is never overwritten, except the public placeholders from
 *     .env.example, which must not run anywhere.
 *  3. Starts PostgreSQL 16 with pgvector through Docker Compose, or uses the
 *     server DATABASE_URL points at (--no-docker), and checks its version,
 *     pgvector and the integration test database (kairos_test).
 *  4. pnpm db:migrate, then scripts/sql/search-indexes.sql, then pnpm db:verify.
 *  5. pnpm db:seed: the demo workspace (skipped when the demo accounts exist).
 *  6. Prints how to start the app and sign in.
 *
 * Every step checks before it acts, so running it again is safe.
 *
 * Only Node built-ins are imported at the top: the script has to run before
 * `pnpm install` has, to install the dependencies itself. `postgres` (already a
 * dependency of the app) is loaded once they are there, so no `psql` is needed;
 * Windows machines rarely have one.
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENV_PATH = path.join(ROOT, ".env");

const USAGE = `Usage: pnpm bootstrap [options]

  --yes            ask nothing (CI); the AI key stays empty
  --docker         require Docker Compose for the database
  --no-docker      use the database DATABASE_URL points at
  --db-port=5433   publish the Docker database on another port (5432 is taken)
  --reset-demo     recreate the demo accounts (pnpm db:seed --reset)
  --no-seed        skip the demo data
  --env-only       write .env and stop
  --check          report what is missing and write nothing
  --allow-remote   allow a DATABASE_URL that is not on this machine
  --help           this text`;

// ---------------------------------------------------------------------------
// Flags
// ---------------------------------------------------------------------------

/** A failure with a message for the user, printed without a stack trace. */
export class SetupError extends Error {}

const BOOLEAN_FLAGS = [
  "yes",
  "docker",
  "no-docker",
  "reset-demo",
  "no-seed",
  "env-only",
  "check",
  "allow-remote",
  "help",
];

/** Parse the command line. Unknown flags are an error: a typo must not silently do the default. */
export function parseFlags(argv) {
  const flags = new Set();
  let dbPort;
  for (const arg of argv) {
    if (arg.startsWith("--db-port=")) {
      const port = Number(arg.slice("--db-port=".length));
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new SetupError(`--db-port needs a port number, got "${arg.slice(10)}".`);
      }
      dbPort = port;
    } else if (arg.startsWith("--") && BOOLEAN_FLAGS.includes(arg.slice(2))) {
      flags.add(arg.slice(2));
    } else {
      throw new SetupError(`Unknown option "${arg}".\n\n${USAGE}`);
    }
  }
  if (flags.has("docker") && flags.has("no-docker")) {
    throw new SetupError("--docker and --no-docker cannot be used together.");
  }
  return {
    yes: flags.has("yes"),
    check: flags.has("check"),
    envOnly: flags.has("env-only"),
    resetDemo: flags.has("reset-demo"),
    noSeed: flags.has("no-seed"),
    allowRemote: flags.has("allow-remote"),
    help: flags.has("help"),
    db: flags.has("no-docker") ? "local" : flags.has("docker") ? "docker" : "auto",
    dbPort,
  };
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

const paint = (code) => (s) => (process.stdout.isTTY ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = paint(1);
const green = paint(32);
const yellow = paint(33);
const red = paint(31);
const dim = paint(2);

let stepNo = 0;
const step = (title) => console.log(`\n${bold(`[${++stepNo}] ${title}`)}`);
const ok = (msg) => console.log(`  ${green("✓")} ${msg}`);
const warn = (msg) => console.log(`  ${yellow("!")} ${msg}`);
const info = (msg) => console.log(`  ${dim(msg)}`);
const fail = (msg) => {
  throw new SetupError(msg);
};

// ---------------------------------------------------------------------------
// Facts read from the repository, so this script cannot drift from the code
// ---------------------------------------------------------------------------

function readRepo(rel, root = ROOT) {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

/** Provider presets, from src/server/llm/core/providers.ts. */
export function providerNames(root = ROOT) {
  const m = /LLM_PROVIDERS\s*=\s*\[([^\]]*)\]/.exec(readRepo("src/server/llm/core/providers.ts", root));
  return m ? [...m[1].matchAll(/"([a-z0-9_-]+)"/g)].map((x) => x[1]) : [];
}

/** The provider the project uses by default; offered first when asking for a key. */
export const DEFAULT_PROVIDER = "gemini";

/** Demo accounts and their shared password, from scripts/seed-demo.ts. */
export function demoAccounts(root = ROOT) {
  const src = readRepo("scripts/seed-demo.ts", root);
  const password = /DEMO_PASSWORD\s*=\s*"([^"]+)"/.exec(src)?.[1];
  const pin = /DEMO_NOTE_PIN\s*=\s*"([^"]+)"/.exec(src)?.[1];
  const domain = /DEMO_DOMAIN\s*=\s*"([^"]+)"/.exec(src)?.[1];
  const accounts = [...src.matchAll(/\{\s*key:\s*"([a-z]+)",\s*name:\s*"([^"]+)"/g)].map((m) => ({
    email: `${m[1]}@${domain}`,
    name: m[2],
  }));
  return { password, pin, accounts };
}

/**
 * The statements of scripts/sql/search-indexes.sql, one by one.
 *
 * `CREATE INDEX CONCURRENTLY` cannot run inside a transaction, so the file is
 * not sent as one batch. The split is on `;` after dropping `--` comment lines,
 * which is enough for this file: no statement in it has a semicolon inside a
 * string literal.
 */
export function searchIndexStatements(root = ROOT) {
  return readRepo("scripts/sql/search-indexes.sql", root)
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// .env: parsed line by line, so comments and unknown lines survive a rewrite
// ---------------------------------------------------------------------------

/**
 * Example values from .env.example. They are public, so they must never count as
 * configured: a copied AUTH_SECRET lets anyone forge a session, and a copied
 * placeholder key would be sent to the provider as if it were real.
 */
const PLACEHOLDERS = [
  /^your-secret-key-here/,
  /^change-me-to-a-random-string/,
  /your-key-here$/,
  /^sk-your-key-here$/,
  /<ref>|<password>|<region>|\[YOUR-PASSWORD\]/,
];
export const isPlaceholder = (value) => PLACEHOLDERS.some((re) => re.test(value));

const keyLine = (key) => new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);

export function parseEnv(text) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text === "" ? [] : text.split(/\r?\n/);
  if (lines.length && lines.at(-1) === "") lines.pop();
  const values = new Map();
  for (const line of lines) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
      v = v.slice(1, -1);
    }
    values.set(m[1], v);
  }
  return { lines, values, eol, dirty: false, addedHeader: false };
}

export function serializeEnv(env) {
  return env.lines.join(env.eol) + env.eol;
}

/** Write `key=value`, in place if the key has a line, else appended under one header. */
function setEnv(env, key, value) {
  const line = `${key}=${value}`;
  const at = env.lines.findIndex((l) => keyLine(key).test(l));
  if (at >= 0) env.lines[at] = line;
  else {
    if (!env.addedHeader) {
      if (env.lines.length && env.lines.at(-1) !== "") env.lines.push("");
      env.lines.push("# Added by pnpm bootstrap");
      env.addedHeader = true;
    }
    env.lines.push(line);
  }
  env.values.set(key, value);
  env.dirty = true;
}

/** Set `key` unless it already holds a real value. Returns what happened. */
export function ensureEnv(env, key, value) {
  const current = env.values.get(key);
  if (current && !isPlaceholder(current)) return "kept";
  setEnv(env, key, value);
  return current ? "replaced the example placeholder" : "added";
}

/**
 * Comment out a line that must not stay active. An empty or placeholder
 * DATABASE_DIRECT_URL would still win over DATABASE_URL in drizzle.config.ts,
 * because `??` does not skip an empty string.
 */
function disableEnv(env, key, why) {
  const at = env.lines.findIndex((l) => keyLine(key).test(l));
  if (at < 0) return false;
  env.lines[at] = `# ${env.lines[at]}   # disabled by pnpm bootstrap: ${why}`;
  env.values.delete(key);
  env.dirty = true;
  return true;
}

/** The database docker-compose.yml creates. Its password is public: local use only. */
export function composeDatabaseUrl(port, database = "kairos") {
  return `postgresql://kairos:kairos@localhost:${port}/${database}`;
}

/** Whether `url` is the Compose database (any port), which this script may move between ports. */
export function isComposeDatabaseUrl(url) {
  try {
    const u = new URL(url);
    return (
      /^postgres(ql)?:$/.test(u.protocol) &&
      u.username === "kairos" &&
      u.password === "kairos" &&
      ["localhost", "127.0.0.1"].includes(u.hostname) &&
      ["/kairos", "/kairos_test"].includes(u.pathname)
    );
  } catch {
    return false;
  }
}

function urlPort(url) {
  return Number(new URL(url).port || 5432);
}

/** The same server and credentials as `url`, another database. */
export function withDatabase(url, database) {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

const randomSecret = (encoding) => crypto.randomBytes(32).toString(encoding);

/**
 * Everything bootstrap writes into .env except the AI key. Pure apart from the
 * secret generator, so the rules can be tested on the real .env.example.
 *
 * Returns one `{ key, what }` per variable it looked at.
 */
export function fillEnv(env, { dbPort, secret = randomSecret } = {}) {
  const report = [];
  const note = (key, what) => report.push({ key, what });

  // 32 random bytes: 43 characters in base64url, 64 in hex. src/env.js and
  // ws-server both require at least 32.
  note("AUTH_SECRET", ensureEnv(env, "AUTH_SECRET", secret("base64url")));
  note("WS_SECRET", ensureEnv(env, "WS_SECRET", secret("hex")));

  // DATABASE_URL: the Compose database unless the user configured their own.
  // A Compose URL is moved when --db-port names another port.
  const current = env.values.get("DATABASE_URL");
  const port = dbPort ?? (current && isComposeDatabaseUrl(current) ? urlPort(current) : 5432);
  if (current && isComposeDatabaseUrl(current) && urlPort(current) !== port) {
    setEnv(env, "DATABASE_URL", composeDatabaseUrl(port));
    note("DATABASE_URL", `moved to port ${port}`);
  } else {
    note("DATABASE_URL", ensureEnv(env, "DATABASE_URL", composeDatabaseUrl(port)));
  }

  const direct = env.values.get("DATABASE_DIRECT_URL");
  if (direct !== undefined && (direct === "" || isPlaceholder(direct))) {
    disableEnv(env, "DATABASE_DIRECT_URL", "a local database needs no separate migration URL");
    note("DATABASE_DIRECT_URL", "disabled the example placeholder (migrations use DATABASE_URL)");
  }

  // The integration suite's own database (tests/integration/harness.ts).
  const dbUrl = env.values.get("DATABASE_URL");
  const testUrl = env.values.get("TEST_DATABASE_URL");
  const wantedTest = withDatabase(dbUrl, "kairos_test");
  if (testUrl && isComposeDatabaseUrl(testUrl) && isComposeDatabaseUrl(dbUrl) && testUrl !== wantedTest) {
    setEnv(env, "TEST_DATABASE_URL", wantedTest);
    note("TEST_DATABASE_URL", `moved to port ${port}`);
  } else {
    note("TEST_DATABASE_URL", ensureEnv(env, "TEST_DATABASE_URL", wantedTest));
  }

  // Compose reads this from the same .env to publish the database port.
  if (dbPort !== undefined || env.values.has("KAIROS_DB_PORT")) {
    if (env.values.get("KAIROS_DB_PORT") !== String(port)) {
      setEnv(env, "KAIROS_DB_PORT", String(port));
      note("KAIROS_DB_PORT", `set to ${port}`);
    } else note("KAIROS_DB_PORT", "kept");
  } else if (port !== 5432) {
    setEnv(env, "KAIROS_DB_PORT", String(port));
    note("KAIROS_DB_PORT", `set to ${port}`);
  }

  for (const [key, value] of [
    ["NEXT_PUBLIC_APP_URL", "http://localhost:3000"],
    ["NEXT_PUBLIC_WS_URL", "http://localhost:3001"],
    ["WS_INTERNAL_URL", "http://localhost:3001"],
    ["WS_PORT", "3001"],
  ]) {
    note(key, ensureEnv(env, key, value));
  }

  // A copied placeholder key counts as configured and is sent to the provider.
  for (const [key, value] of [...env.values]) {
    if (/^LLM_.*API_KEY/.test(key) && value && isPlaceholder(value)) {
      setEnv(env, key, "");
      note(key, "emptied the example placeholder");
    }
  }
  return report;
}

/** The key variable the configured provider reads, and whether it holds a key. */
export function aiStatus(values) {
  const provider = values.get("LLM_PROVIDER") || undefined;
  const keyVar = provider ? `LLM_API_KEY_${provider.toUpperCase()}` : "LLM_API_KEY";
  const key = values.get(keyVar) || values.get("LLM_API_KEY") || "";
  return { provider, keyVar, configured: Boolean(key) && !isPlaceholder(key) };
}

// ---------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------

/** How to call pnpm from here, on every platform. */
export function pnpmCommand(env = process.env, platform = process.platform) {
  const exec = env.npm_execpath;
  if (exec && /pnpm/i.test(path.basename(exec))) {
    return /\.[cm]?js$/.test(exec) ? { cmd: process.execPath, pre: [exec], shell: false } : { cmd: exec, pre: [], shell: false };
  }
  // Node refuses to spawn a .cmd without a shell on Windows (CVE-2024-27980).
  // Every argument passed below is a fixed string, never user input.
  return platform === "win32" ? { cmd: "pnpm.cmd", pre: [], shell: true } : { cmd: "pnpm", pre: [], shell: false };
}

function run(cmd, args, { capture = false, shell = false, env = process.env } = {}) {
  const res = spawnSync(cmd, args, { cwd: ROOT, stdio: capture ? "pipe" : "inherit", encoding: "utf8", shell, env });
  return { code: res.status ?? (res.error ? 127 : 1), out: `${res.stdout ?? ""}${res.stderr ?? ""}` };
}

function runPnpm(args, opts = {}) {
  const p = pnpmCommand();
  return run(p.cmd, [...p.pre, ...args], { ...opts, shell: p.shell });
}

const dockerCompose = (args, opts) => run("docker", ["compose", ...args], opts);

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => srv.close(() => resolve(true)));
    srv.listen(port, "127.0.0.1");
  });
}

// ---------------------------------------------------------------------------
// Prompts: no dependencies, and the key is read without echo
// ---------------------------------------------------------------------------

async function ask(question, fallback = "") {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`  ${question}${fallback ? ` [${fallback}]` : ""}: `)).trim();
  rl.close();
  return answer || fallback;
}

function askHidden(question) {
  return new Promise((resolve) => {
    process.stdout.write(`  ${question}: `);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const onData = (chunk) => {
      for (const c of chunk) {
        if (c === "\r" || c === "\n" || c === "\u0004") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          resolve(value.trim());
          return;
        }
        if (c === "\u0003") {
          stdin.setRawMode(false);
          process.stdout.write("\n");
          process.exit(130);
        }
        if (c === "\u007f" || c === "\b") value = value.slice(0, -1);
        else value += c;
      }
    };
    stdin.on("data", onData);
  });
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

function checkNode(opts) {
  step("Node.js and dependencies");
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 18)) {
    fail(
      `Node ${process.versions.node} is too old. KAIROS needs Node 22.18 or newer ` +
        "(`pnpm dev` runs server.ts with Node's built-in TypeScript support). Install Node 24 LTS from https://nodejs.org/.",
    );
  }
  ok(`Node ${process.versions.node}`);
  if (major >= 25) warn("Node 25+ no longer ships corepack: if `pnpm` is missing, `npm i -g pnpm@10`.");

  if (!fs.existsSync(path.join(ROOT, "node_modules", ".modules.yaml"))) {
    if (opts.check) return warn("Dependencies are not installed: run `pnpm install`.");
    info("Dependencies are not installed. Running `pnpm install --frozen-lockfile`...");
    if (runPnpm(["install", "--frozen-lockfile"]).code !== 0) {
      fail("`pnpm install` failed (see above). Enable pnpm with `corepack enable`, or `npm i -g pnpm@10`, and run this again.");
    }
  }
  ok("dependencies installed");

  // pnpm 10 skips dependency build scripts, and argon2 then loads a prebuilt
  // binary. Those exist for Windows x64, macOS and Linux, not for Windows ARM64.
  try {
    createRequire(path.join(ROOT, "package.json"))("argon2");
    ok("argon2 loads (password hashing)");
  } catch (err) {
    fail(
      `argon2 does not load on ${process.platform}-${process.arch}: ${String(err.message).split("\n")[0]}\n` +
        "  There is no prebuilt binary for this platform. Install C++ build tools (Windows: Visual Studio Build Tools;\n" +
        "  macOS: xcode-select --install), then `pnpm rebuild argon2`.",
    );
  }
}

async function configureEnv(opts) {
  step(".env");
  const existed = fs.existsSync(ENV_PATH);
  const env = parseEnv(existed ? fs.readFileSync(ENV_PATH, "utf8") : "");

  if (opts.check) {
    if (!existed) warn(".env does not exist yet (pnpm bootstrap creates it).");
    for (const key of ["AUTH_SECRET", "WS_SECRET", "DATABASE_URL"]) {
      const v = env.values.get(key);
      if (!v) warn(`${key} is not set`);
      else if (isPlaceholder(v)) warn(`${key} is the public example value from .env.example`);
      else ok(`${key} is set`);
    }
    return env;
  }

  if (!existed) info(".env does not exist yet: creating it (git ignores it).");
  for (const { key, what } of fillEnv(env, { dbPort: opts.dbPort })) {
    if (what === "kept") info(`${key}: kept`);
    else ok(`${key}: ${what}`);
  }

  // The AI key: the one value this script cannot make up.
  const ai = aiStatus(env.values);
  if (ai.configured) {
    ok(`AI: ${ai.provider ?? "custom endpoint"}, key in ${ai.keyVar}`);
  } else if (!opts.yes && process.stdin.isTTY) {
    const presets = providerNames();
    const suggested = ai.provider ?? (presets.includes(DEFAULT_PROVIDER) ? DEFAULT_PROVIDER : "");
    console.log(`  The AI agents need a provider key. Presets: ${presets.join(", ")}.`);
    const chosen = (await ask("Provider (Enter accepts, '-' sets it up later)", suggested)).toLowerCase();
    if (chosen === "-" || chosen === "") {
      info("AI: left for later");
    } else if (!presets.includes(chosen)) {
      warn(`"${chosen}" is not a preset: set LLM_BASE_URL, LLM_API_KEY and LLM_MODEL by hand (see .env.example).`);
    } else {
      const keyVar = `LLM_API_KEY_${chosen.toUpperCase()}`;
      const key = await askHidden(`API key for ${chosen} (input hidden, Enter = later)`);
      if (key) {
        setEnv(env, "LLM_PROVIDER", chosen);
        setEnv(env, keyVar, key);
        ok(`AI: LLM_PROVIDER=${chosen}, key saved in ${keyVar}`);
      } else info("AI: left for later");
    }
  } else {
    warn("AI key not set: everything except the AI agents works. How to add it is printed at the end.");
  }

  // Values from the shell win over .env, in the app and in every script: say so.
  for (const key of ["DATABASE_URL", "DATABASE_DIRECT_URL", "TEST_DATABASE_URL"]) {
    if (process.env[key] && process.env[key] !== env.values.get(key)) {
      warn(`${key} is set in your shell and overrides .env for this run and for pnpm dev. Unset it to use .env.`);
    }
  }

  if (env.dirty) {
    fs.writeFileSync(ENV_PATH, serializeEnv(env), { mode: 0o600 });
    ok("wrote .env");
  } else info(".env unchanged");
  return env;
}

/** The value the app will see: the shell first, then .env (dotenv and Next do not override). */
const effective = (env, key) => process.env[key] || env.values.get(key) || "";

async function startDatabase(env, opts) {
  step("Database: PostgreSQL 16 + pgvector");
  const url = effective(env, "DATABASE_URL");
  let mode = opts.db;
  if (mode === "auto") {
    // Docker only for the Compose database. A DATABASE_URL of the user's own
    // is used as it is: starting a container next to it would fight it for the port.
    mode = url && !isComposeDatabaseUrl(url) ? "local" : "docker";
    if (mode === "docker") {
      if (dockerCompose(["version"], { capture: true }).code !== 0) {
        mode = "local";
        info("Docker Compose not found: using DATABASE_URL as configured.");
      } else if (run("docker", ["info", "--format", "{{.ServerVersion}}"], { capture: true }).code !== 0) {
        mode = "local";
        warn("Docker is installed but not running: using DATABASE_URL as configured. Start Docker Desktop to use the bundled database.");
      }
    }
  } else if (mode === "docker") {
    if (dockerCompose(["version"], { capture: true }).code !== 0) {
      fail("Docker Compose not found. Install Docker Desktop (Windows, macOS) or Docker Engine with the compose plugin (Linux).");
    }
    if (run("docker", ["info", "--format", "{{.ServerVersion}}"], { capture: true }).code !== 0) {
      fail("Docker is installed but not running. Start Docker Desktop and run this again.");
    }
  }

  if (mode === "local") {
    info(`Using DATABASE_URL (${redact(url) || "not set"}).`);
    return mode;
  }
  if (opts.check) {
    ok("would start the `db` service with Docker Compose");
    return mode;
  }

  const port = isComposeDatabaseUrl(url) ? urlPort(url) : 5432;
  const composeEnv = { ...process.env, KAIROS_DB_PORT: String(port) };
  const running = dockerCompose(["ps", "--status", "running", "--services"], { capture: true, env: composeEnv }).out;
  if (!/^db$/m.test(running) && !(await portFree(port))) {
    fail(
      `Port ${port} is already in use (a PostgreSQL installed on this machine?).\n` +
        "  Stop it, or publish the container elsewhere with `pnpm bootstrap --db-port=5433`,\n" +
        "  or use that server instead with `pnpm bootstrap --no-docker` (see README, Without Docker).",
    );
  }
  info("docker compose up -d --wait db");
  if (dockerCompose(["up", "-d", "--wait", "db"], { env: composeEnv }).code !== 0) fail("`docker compose up` failed (see above).");
  ok(`db container is healthy on 127.0.0.1:${port}`);
  return mode;
}

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "::1", "[::1]", "db", "postgres"];

/** Same rule as scripts/seed-demo.ts: migrating and seeding a shared database is its owner's call (ADR-0003). */
export function isLocalDatabaseUrl(url) {
  try {
    return LOCAL_HOSTS.includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

const redact = (url) => (url ?? "").replace(/\/\/([^:@/]+):[^@]*@/, "//$1:***@");

async function connect(url, { attempts = 20 } = {}) {
  const { default: postgres } = await import("postgres");
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => undefined, connect_timeout: 5 });
  for (let i = 1; ; i++) {
    try {
      await sql`select 1`;
      return sql;
    } catch (err) {
      if (i >= attempts) {
        await sql.end({ timeout: 1 });
        throw err;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

function pgvectorHelp() {
  return [
    "  pgvector 0.7 or newer is required (migration 0049 uses halfvec). Without Docker:",
    "    Windows  PostgreSQL 16 from https://www.postgresql.org/download/windows/, then pgvector built with",
    "             Visual Studio Build Tools (https://github.com/pgvector/pgvector#windows). Docker Desktop is simpler.",
    "    macOS    brew install postgresql@16 pgvector && brew services start postgresql@16",
    "    Linux    apt install postgresql-16-pgvector from the PGDG repository (https://wiki.postgresql.org/wiki/Apt);",
    "             Ubuntu 24.04's own package is 0.6.0, too old.",
    "  Then, as a superuser:",
    "    CREATE ROLE kairos LOGIN SUPERUSER PASSWORD 'kairos';",
    "    CREATE DATABASE kairos OWNER kairos;",
    "    CREATE DATABASE kairos_test OWNER kairos;",
  ].join("\n");
}

/** `version >= min` for dotted versions ("0.8.0" vs "0.7"). */
export function atLeast(version, min) {
  const a = String(version).split(".").map((n) => Number.parseInt(n, 10) || 0);
  const b = String(min).split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

async function checkDatabase(env, opts) {
  step("PostgreSQL, pgvector and the test database");
  const url = effective(env, "DATABASE_URL");
  if (!url) fail("DATABASE_URL is not set.");
  if (!isLocalDatabaseUrl(url) && !opts.allowRemote) {
    fail(
      `DATABASE_URL points at ${new URL(url).hostname}, not this machine. This script migrates and seeds the\n` +
        "  database, which on a shared or hosted one is its owner's decision (ADR-0003). Pass --allow-remote if you mean it.",
    );
  }
  let sql;
  try {
    sql = await connect(url);
  } catch (err) {
    fail(`Cannot connect to ${redact(url)}: ${err.message}\n${pgvectorHelp()}`);
  }
  let canCreate = false;
  try {
    const [{ server_version: version }] = await sql`show server_version`;
    ok(`PostgreSQL ${version}`);
    if (!String(version).startsWith("16")) warn("KAIROS is developed, tested and documented on PostgreSQL 16.");

    const [vec] = await sql`
      select default_version, installed_version from pg_available_extensions where name = 'vector'`;
    if (!vec) fail(`pgvector is not installed on this server.\n${pgvectorHelp()}`);
    if (!atLeast(vec.default_version, "0.7.0")) fail(`pgvector ${vec.default_version} is too old.\n${pgvectorHelp()}`);
    if (vec.installed_version && !atLeast(vec.installed_version, "0.7.0")) {
      fail(`This database has pgvector ${vec.installed_version}. As a superuser: ALTER EXTENSION vector UPDATE;`);
    }
    ok(`pgvector ${vec.default_version} available`);

    const [role] = await sql`select rolsuper, rolcreatedb from pg_roles where rolname = current_user`;
    canCreate = Boolean(role?.rolsuper || role?.rolcreatedb);
    if (!role?.rolsuper) {
      warn("The role is not a superuser. Migration 0044 needs `vector` created once by a superuser:");
      info("    CREATE EXTENSION IF NOT EXISTS vector;   -- in this database");
      warn("The integration tests need a superuser: they create `vector` in a scratch schema on every run.");
    }

    const testUrl = effective(env, "TEST_DATABASE_URL");
    if (!testUrl) return;
    const testName = new URL(testUrl).pathname.slice(1);
    if (!/^[A-Za-z0-9_]+$/.test(testName)) fail(`Unexpected test database name: ${testName}`);
    const sameServer = new URL(testUrl).host === new URL(url).host;
    if (sameServer && testName === new URL(url).pathname.slice(1)) {
      fail("TEST_DATABASE_URL names the same database as DATABASE_URL. The integration tests need their own, empty one.");
    }
    if (sameServer) {
      const [exists] = await sql`select 1 from pg_database where datname = ${testName}`;
      if (!exists) {
        if (opts.check) return warn(`${testName} does not exist`);
        if (!canCreate) return warn(`${testName} does not exist and this role cannot create it: create it as a superuser.`);
        await sql.unsafe(`create database "${testName}"`);
        ok(`created ${testName} (for pnpm test:integration)`);
        return;
      }
    }
    // The harness creates `vector` inside each scratch schema. An extension
    // already installed elsewhere in that database hides the types from it.
    let test;
    try {
      test = await connect(testUrl, { attempts: 3 });
    } catch (err) {
      return warn(`Cannot connect to TEST_DATABASE_URL (${redact(testUrl)}): ${err.message}. pnpm test:integration needs it.`);
    }
    try {
      const [ext] = await test`
        select n.nspname as schema from pg_extension e
        join pg_namespace n on n.oid = e.extnamespace where e.extname = 'vector'`;
      if (ext) {
        warn(`${testName} has the vector extension in schema "${ext.schema}"; the integration tests refuse it.`);
        info(`    Point TEST_DATABASE_URL at an empty database, or: DROP EXTENSION vector CASCADE; in ${testName}.`);
      } else ok(`${testName} exists and is empty of extensions, as the integration tests need`);
    } finally {
      await test.end({ timeout: 2 });
    }
  } finally {
    await sql.end({ timeout: 2 });
  }
}

function migrate() {
  step("Migrations (pnpm db:migrate)");
  // Never db:push (ADR-0003): it cannot create the pgvector columns, triggers
  // and extension that live in raw SQL migrations.
  if (runPnpm(["run", "db:migrate"]).code !== 0) fail("`pnpm db:migrate` failed (see above).");
  ok("migrations applied");
}

async function searchIndexes(env) {
  step("Search indexes (scripts/sql/search-indexes.sql)");
  const statements = searchIndexStatements();
  const sql = await connect(effective(env, "DATABASE_DIRECT_URL") || effective(env, "DATABASE_URL"));
  let skipped = 0;
  try {
    let trigramUnavailable = false;
    for (const statement of statements) {
      const trigram = /pg_trgm|gin_trgm_ops/.test(statement);
      if (trigram && trigramUnavailable) {
        skipped += 1;
        continue;
      }
      try {
        // Simple protocol: one statement, outside any transaction block.
        await sql.unsafe(statement).simple();
      } catch (err) {
        // The pg_trgm block is optional (the SQL file says so); everything else is not.
        if (!trigram) throw err;
        trigramUnavailable = true;
        skipped += 1;
        warn(`pg_trgm is unavailable (${err.message}); prefix search stays correct, only slower.`);
      }
    }
  } finally {
    await sql.end({ timeout: 2 });
  }
  ok(`${statements.length - skipped} of ${statements.length} statements applied`);
}

function verify() {
  step("Schema check (pnpm db:verify)");
  const r = runPnpm(["run", "db:verify"], { capture: true });
  const missing = /(\d+) missing\b/.exec(r.out);
  if (r.code !== 0 || missing) {
    console.log(r.out);
    fail(`pnpm db:verify reports ${missing ? `${missing[1]} missing` : "a problem"} (see above).`);
  }
  ok("tables, columns, indexes, extensions and triggers present");
}

function seed(opts) {
  step("Demo workspace (pnpm db:seed)");
  if (runPnpm(["run", "db:seed", ...(opts.resetDemo ? ["--reset"] : [])]).code !== 0) {
    fail("`pnpm db:seed` failed (see above).");
  }
}

/** How AI stands, and how to turn it on: the one manual step. */
function aiLines(env) {
  const ai = aiStatus(env.values);
  if (ai.configured) {
    return [`  AI: ${green(`configured (${ai.provider ?? "custom endpoint"})`)}. Check the endpoint with pnpm llm:probe.`];
  }
  const presets = providerNames();
  const provider = ai.provider ?? (presets.includes(DEFAULT_PROVIDER) ? DEFAULT_PROVIDER : "<provider>");
  return [
    `  AI: ${yellow("not configured")}. Everything else works. To turn the agents on, add to .env:`,
    `    LLM_PROVIDER=${provider}`,
    `    LLM_API_KEY_${provider.toUpperCase()}=<your key>`,
    "  then restart pnpm dev and pnpm ws:dev, and run pnpm llm:probe.",
  ];
}

function summary(env, opts) {
  const { password, pin, accounts } = demoAccounts();
  const lines = [
    "",
    bold(green("KAIROS is ready.")),
    "",
    "  Start, in two terminals:",
    "    pnpm dev       the app on http://localhost:3000",
    "    pnpm ws:dev    realtime chat, live notifications and the scheduled agents (port 3001)",
    "  Production build (demo, screenshots):  pnpm preview",
    "  Tests:  pnpm check  ·  pnpm test  ·  pnpm test:integration",
  ];
  if (!opts.noSeed) {
    lines.push("", `  Demo accounts, password ${bold(password ?? "(see scripts/seed-demo.ts)")}:`);
    for (const a of accounts) lines.push(`    ${a.email.padEnd(28)} ${a.name}`);
    if (pin) lines.push(`  The locked note's PIN is ${pin}.`);
  }
  lines.push("", ...aiLines(env));
  console.log(lines.join("\n"));
}

// ---------------------------------------------------------------------------

export async function main(argv = process.argv.slice(2)) {
  const opts = parseFlags(argv);
  if (opts.help) return console.log(USAGE);
  console.log(
    bold("KAIROS bootstrap") +
      dim(`  (${process.platform}-${process.arch}${opts.check ? ", check only: nothing is written" : ""})`),
  );
  checkNode(opts);
  const env = await configureEnv(opts);
  if (opts.check) {
    await startDatabase(env, opts);
    return console.log(`\n${green("Check finished.")} Nothing was written.`);
  }
  if (opts.envOnly) {
    console.log(`\n${green(".env is ready.")} Database steps skipped (--env-only).\n`);
    return console.log(aiLines(env).join("\n"));
  }
  await startDatabase(env, opts);
  await checkDatabase(env, opts);
  migrate();
  await searchIndexes(env);
  verify();
  if (!opts.noSeed) seed(opts);
  summary(env, opts);
}

function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().catch((err) => {
    if (err instanceof SetupError) console.error(`\n${red("✗")} ${err.message}\n`);
    else console.error(err);
    process.exit(1);
  });
}
