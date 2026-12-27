/**
 * README.md against the code it describes: every `pnpm …` command it tells a
 * reader to run exists, the bootstrap options it lists are the ones the script
 * accepts, and the demo accounts are the ones the seed creates. The steps
 * themselves are run end to end by the CI `smoke` job.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { demoAccounts, parseFlags } from "../../scripts/setup.mjs";

const root = path.resolve(__dirname, "../..");
const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
const scripts = (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
  scripts: Record<string, string>;
}).scripts;

/** pnpm's own commands, which are not package scripts. */
const PNPM_BUILTINS = new Set(["install", "rebuild", "dlx", "approve-builds"]);

describe("README", () => {
  it("names only pnpm commands that exist", () => {
    const named = new Set(
      [...readme.matchAll(/`pnpm ([a-z][a-z:-]*\*?)/g), ...readme.matchAll(/^pnpm ([a-z][a-z:-]*)/gm)].map((m) => m[1]!),
    );
    // "db:migrate / db:generate" in the scripts table drops the prefix after the first.
    for (const m of readme.matchAll(/ \/ `?(db:[a-z]+)`?/g)) named.add(m[1]!);
    const missing = [...named].filter((name) => {
      if (PNPM_BUILTINS.has(name)) return false;
      if (name.endsWith("*")) return !Object.keys(scripts).some((s) => s.startsWith(name.slice(0, -1)));
      return !(name in scripts);
    });
    expect(missing).toEqual([]);
    expect(named.size).toBeGreaterThan(10);
  });

  it("lists bootstrap options the script accepts", () => {
    const section = readme.slice(readme.indexOf("Options: `--"), readme.indexOf("### The AI key"));
    const options = [...section.matchAll(/`(--[a-z-]+)(?:=\d+)?`/g)].map((m) => m[0].slice(1, -1));
    expect(options.length).toBeGreaterThan(5);
    for (const option of options) expect(() => parseFlags([option]), option).not.toThrow();
  });

  it("lists the demo accounts the seed creates, and not their password", () => {
    const { accounts, password, pin } = demoAccounts(root);
    expect(accounts).toHaveLength(5);
    for (const { email } of accounts) expect(readme).toContain(`\`${email}\``);
    expect(readme).not.toContain(password!);
    expect(readme).not.toContain(pin!);
  });

  it("does not tell anyone to use db:push", () => {
    expect(readme).not.toMatch(/pnpm db:push/);
  });
});
