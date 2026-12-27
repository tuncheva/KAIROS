#!/usr/bin/env node
/**
 * Smoke test for a running KAIROS server: the requests a visitor without a
 * session makes first, and what each must answer.
 *
 *   pnpm build && pnpm start > server.log 2>&1 &
 *   node scripts/setup-smoke.mjs http://localhost:3000 --log=server.log
 *
 * The CI `smoke` job runs it after `pnpm bootstrap` on a fresh runner. It exists
 * because a signed-out visit to any protected page once answered 500, in
 * development and in production alike, while every other job stayed green:
 * nothing in CI started the app and asked it for a page.
 *
 * Plain JavaScript with no dependencies, like scripts/setup.mjs. Exit code 0
 * when every check passes, 1 otherwise.
 */

import fs from "node:fs";
import { fileURLToPath } from "node:url";

/** A redirect to the sign-in form on `/`, which brings the visitor back to `path`. */
function signInRedirect(path) {
  return (res, base) => {
    if (res.status < 300 || res.status > 308) return `expected a redirect to sign in, got ${res.status}`;
    const location = res.headers.get("location");
    if (!location) return `${res.status} without a Location header`;
    const target = new URL(location, base);
    if (target.origin !== new URL(base).origin) return `redirects off the site, to ${target.origin}`;
    if (target.pathname !== "/") return `redirects to ${target.pathname}, not to the sign-in form on /`;
    if (target.searchParams.get("callbackUrl") !== path) {
      return `callbackUrl is ${JSON.stringify(target.searchParams.get("callbackUrl"))}, expected ${JSON.stringify(path)}`;
    }
    return null;
  };
}

const status = (expected) => (res) => (res.status === expected ? null : `expected ${expected}, got ${res.status}`);

/**
 * What a visitor without a session gets. `check` returns null when the answer is
 * right, or what is wrong with it.
 */
export const CHECKS = [
  { name: "home page (sign-in form)", method: "GET", path: "/", check: status(200) },
  { name: "public page", method: "GET", path: "/privacy", check: status(200) },
  { name: "dashboard, signed out", method: "GET", path: "/dashboard", check: signInRedirect("/dashboard") },
  { name: "assistant, signed out", method: "GET", path: "/chat/ai", check: signInRedirect("/chat/ai") },
  { name: "projects, signed out", method: "GET", path: "/projects", check: signInRedirect("/projects") },
  {
    name: "AI chat API, signed out",
    method: "POST",
    path: "/api/ai/chat",
    body: "{}",
    // The cookie gate redirects before the route's own 401; either refuses.
    check: (res) =>
      res.status === 401 || (res.status >= 300 && res.status <= 308)
        ? null
        : `expected a refusal (401 or a redirect), got ${res.status}`,
  },
  {
    name: "scheduler endpoint without the shared secret",
    method: "POST",
    path: "/api/internal/ai/run-schedules",
    check: status(401),
  },
];

/** Runs every check once against `base`. Returns one result per check. */
export async function runChecks(base, { checks = CHECKS, fetchImpl = fetch } = {}) {
  const results = [];
  for (const c of checks) {
    const url = new URL(c.path, base);
    let problem;
    try {
      const res = await fetchImpl(url, {
        method: c.method,
        redirect: "manual",
        headers: c.body ? { "content-type": "application/json" } : {},
        body: c.body,
        signal: AbortSignal.timeout(120_000),
      });
      problem = c.check(res, base);
      await res.body?.cancel();
    } catch (err) {
      problem = `request failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    results.push({ name: c.name, method: c.method, path: c.path, problem });
  }
  return results;
}

/** Waits until `base` answers at all (any status), for up to `timeoutMs`. */
export async function waitForServer(base, { timeoutMs = 120_000, intervalMs = 1_000, fetchImpl = fetch } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetchImpl(new URL("/", base), { redirect: "manual", signal: AbortSignal.timeout(30_000) });
      await res.body?.cancel();
      return true;
    } catch {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
}

/** The server's ready line (server.ts) has to say it serves the production build. */
export function checkServerLog(text) {
  const ready = text.split(/\r?\n/).find((line) => line.startsWith("> Ready on "));
  if (!ready) return "the server log has no `> Ready on` line";
  if (!ready.includes("(production)")) return `the server is not in production mode: ${ready.trim()}`;
  return null;
}

export function parseArgs(argv) {
  let base = "http://localhost:3000";
  let log;
  for (const arg of argv) {
    if (arg.startsWith("--log=")) log = arg.slice("--log=".length);
    else if (arg.startsWith("--")) throw new Error(`Unknown option ${arg}`);
    else base = arg;
  }
  return { base, log };
}

async function main() {
  const { base, log } = parseArgs(process.argv.slice(2));
  if (!(await waitForServer(base))) {
    console.error(`No answer from ${base} within two minutes.`);
    if (log && fs.existsSync(log)) console.error(fs.readFileSync(log, "utf8"));
    process.exit(1);
  }

  let failed = 0;
  if (log) {
    const problem = checkServerLog(fs.readFileSync(log, "utf8"));
    console.log(`${problem ? "FAIL" : "ok  "}  server mode${problem ? ` — ${problem}` : ""}`);
    if (problem) failed++;
  }
  for (const r of await runChecks(base)) {
    console.log(`${r.problem ? "FAIL" : "ok  "}  ${r.method} ${r.path}  (${r.name})${r.problem ? ` — ${r.problem}` : ""}`);
    if (r.problem) failed++;
  }
  if (failed) {
    console.error(`\n${failed} smoke check(s) failed.`);
    process.exit(1);
  }
  console.log("\nAll smoke checks passed.");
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
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
