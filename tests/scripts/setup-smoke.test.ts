/**
 * scripts/setup-smoke.mjs, the CI `smoke` job's checks, against a stand-in
 * server: one that answers like the app should, and one with the fault the job
 * exists for — a 500 for every protected page requested without a session.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { CHECKS, checkServerLog, parseArgs, runChecks, waitForServer } from "../../scripts/setup-smoke.mjs";

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

const servers: http.Server[] = [];

async function serve(handler: Handler): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

const PUBLIC = new Set(["/", "/privacy"]);

/** How the app answers a visitor without a session. */
function healthy(location: (path: string) => string): Handler {
  return (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (PUBLIC.has(url.pathname)) return res.writeHead(200).end("<html></html>");
    if (url.pathname.startsWith("/api/internal")) return res.writeHead(401).end("Unauthorized");
    res.writeHead(307, { Location: location(url.pathname + url.search) }).end();
  };
}

const relative = (path: string) => `/?${new URLSearchParams({ callbackUrl: path }).toString()}`;

describe("smoke checks", () => {
  it("pass against a server that redirects signed-out visitors to sign in", async () => {
    const base = await serve(healthy(relative));
    const results = await runChecks(base);
    expect(results.filter((r) => r.problem)).toEqual([]);
    expect(results).toHaveLength(CHECKS.length);
  });

  it("accept an absolute redirect on the same origin", async () => {
    let origin = "";
    const base = await serve(healthy((path) => `${origin}${relative(path)}`));
    origin = base;
    expect((await runChecks(base)).filter((r) => r.problem)).toEqual([]);
  });

  it("fail every protected page that answers 500 without a session", async () => {
    const base = await serve((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      if (PUBLIC.has(url.pathname)) return res.writeHead(200).end();
      if (url.pathname.startsWith("/api/internal")) return res.writeHead(401).end();
      res.writeHead(500).end("Internal Server Error");
    });
    const failed = (await runChecks(base)).filter((r) => r.problem).map((r) => `${r.method} ${r.path}`);
    expect(failed).toEqual(["GET /dashboard", "GET /chat/ai", "GET /projects", "POST /api/ai/chat"]);
  });

  it("fail a redirect to another host, or one that loses the way back", async () => {
    const offsite = await serve(healthy((path) => `http://localhost:3000${relative(path)}`));
    const r1 = (await runChecks(offsite)).find((r) => r.path === "/dashboard");
    expect(r1?.problem).toMatch(/off the site/);

    const lost = await serve(healthy(() => "/"));
    const r2 = (await runChecks(lost)).find((r) => r.path === "/dashboard");
    expect(r2?.problem).toMatch(/callbackUrl/);
  });

  it("fail a scheduler endpoint that runs without the secret", async () => {
    const base = await serve((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname.startsWith("/api/internal")) return res.writeHead(200).end("{}");
      healthy(relative)(req, res);
    });
    const r = (await runChecks(base)).find((x) => x.path === "/api/internal/ai/run-schedules");
    expect(r?.problem).toBe("expected 401, got 200");
  });

  it("report a server that does not answer", async () => {
    expect(await waitForServer("http://127.0.0.1:1", { timeoutMs: 200, intervalMs: 50 })).toBe(false);
    const base = await serve(healthy(relative));
    expect(await waitForServer(base, { timeoutMs: 1_000 })).toBe(true);
  });
});

describe("server log", () => {
  it("wants the ready line to say production", () => {
    expect(checkServerLog("> Ready on http://localhost:3000 (production)\n")).toBeNull();
    expect(checkServerLog("> Ready on http://localhost:3000 (development)\n")).toMatch(/not in production/);
    expect(checkServerLog("> Ready on http://localhost:3000\n")).toMatch(/not in production/);
    expect(checkServerLog("> Failed to start server\n")).toMatch(/no `> Ready on`/);
  });

  it("reads the base URL and the log path from the command line", () => {
    expect(parseArgs([])).toEqual({ base: "http://localhost:3000", log: undefined });
    expect(parseArgs(["http://127.0.0.1:4000", "--log=server.log"])).toEqual({
      base: "http://127.0.0.1:4000",
      log: "server.log",
    });
    expect(() => parseArgs(["--nope"])).toThrow(/Unknown option/);
  });
});
