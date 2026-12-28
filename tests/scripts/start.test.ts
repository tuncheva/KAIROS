/**
 * `pnpm start` and `pnpm preview` serve the production build.
 *
 * pnpm sets no NODE_ENV, so `server.ts` used to start the dev server for both.
 * The test runs the real `start` command from package.json in an empty folder,
 * where Next fails fast and says which mode it was in: production looks for a
 * build in `.next`, development for a `pages` or `app` directory. Nothing is
 * built and no port is left open.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
const scripts = (
  JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  }
).scripts;
const empty = fs.mkdtempSync(path.join(os.tmpdir(), "kairos-start-"));

afterAll(() => {
  fs.rmSync(empty, { recursive: true, force: true });
});

/** Runs `node <args>` the way the script would, with server.ts resolved from the repo. */
function run(
  command: string,
  env: Record<string, string | undefined>,
): Promise<{ code: number | null; output: string }> {
  const [bin, ...args] = command.split(" ");
  expect(bin).toBe("node");
  const resolved = args.map((a) =>
    a === "server.ts" ? path.join(root, "server.ts") : a,
  );
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, PORT: "0", ...env }))
    if (v !== undefined) childEnv[k] = v;
  return new Promise((resolve) => {
    const child: ChildProcessWithoutNullStreams = spawn(
      process.execPath,
      resolved,
      {
        cwd: empty,
        env: childEnv as NodeJS.ProcessEnv,
        stdio: "pipe",
      },
    );
    let output = "";
    child.stdout.on("data", (d: Buffer) => (output += d.toString()));
    child.stderr.on("data", (d: Buffer) => (output += d.toString()));
    const timer = setTimeout(() => child.kill("SIGKILL"), 45_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

/** The server command at the end of a script (`preview` builds first). */
function serverCommand(script: string): string {
  return script.split("&&").at(-1)!.trim();
}

describe("production start", () => {
  it.each(["start", "preview"])(
    "`pnpm %s` serves the production build, with NODE_ENV unset",
    async (name) => {
      const command = serverCommand(scripts[name]!);
      expect(command).toContain("server.ts");

      const { code, output } = await run(command, { NODE_ENV: undefined });
      expect(code).toBe(1);
      expect(output).toMatch(/production build/i);
      expect(output).not.toMatch(/`pages` or `app` directory/);
    },
    60_000,
  );

  it("`pnpm preview` builds before it starts", () => {
    expect(scripts.preview).toMatch(/^next build && /);
  });

  it("without --prod and NODE_ENV, server.ts is still the dev server (`pnpm dev`)", async () => {
    const { code, output } = await run(
      "node --disable-warning=ExperimentalWarning server.ts",
      { NODE_ENV: undefined },
    );
    expect(code).toBe(1);
    expect(output).toMatch(/`pages` or `app` directory/);
  }, 60_000);
});
