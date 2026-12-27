/**
 * Which dependencies may run install scripts (`pnpm.onlyBuiltDependencies` in
 * package.json) and which are skipped on purpose (`ignoredBuiltDependencies`).
 *
 * Without the lists pnpm 10 skips every build script, warns on each install and
 * asks the user to run `pnpm approve-builds`. argon2 has to be allowed: its
 * install script picks the prebuilt binary and compiles one where none is
 * shipped (Windows on ARM). The test walks the installed packages, so a new
 * dependency with a build script fails here until someone decides about it.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
  pnpm?: { onlyBuiltDependencies?: string[]; ignoredBuiltDependencies?: string[] };
};
const allowed = pkg.pnpm?.onlyBuiltDependencies ?? [];
const ignored = pkg.pnpm?.ignoredBuiltDependencies ?? [];

/** Every installed package that pnpm would build: an install script or a binding.gyp. */
function packagesWithBuildScripts(): string[] {
  const store = path.join(root, "node_modules", ".pnpm");
  const found = new Set<string>();
  for (const entry of fs.readdirSync(store)) {
    const modules = path.join(store, entry, "node_modules");
    if (!fs.existsSync(modules)) continue;
    for (const name of fs.readdirSync(modules)) {
      const names = name.startsWith("@")
        ? fs.readdirSync(path.join(modules, name)).map((n) => `${name}/${n}`)
        : [name];
      for (const n of names) {
        const dir = path.join(modules, n);
        // Symlinks are the package's dependencies; each is visited in its own entry.
        if (fs.lstatSync(dir).isSymbolicLink()) continue;
        const manifest = path.join(dir, "package.json");
        if (!fs.existsSync(manifest)) continue;
        const json = JSON.parse(fs.readFileSync(manifest, "utf8")) as {
          name: string;
          scripts?: Record<string, string>;
        };
        const s = json.scripts ?? {};
        if (s.preinstall || s.install || s.postinstall || fs.existsSync(path.join(dir, "binding.gyp"))) {
          found.add(json.name);
        }
      }
    }
  }
  return [...found].sort();
}

describe("pnpm build policy", () => {
  it("lets argon2 run its install script", () => {
    expect(allowed).toContain("argon2");
  });

  it("decides about every installed package with a build script", () => {
    const decided = new Set([...allowed, ...ignored]);
    expect(packagesWithBuildScripts().filter((name) => !decided.has(name))).toEqual([]);
  });

  it("puts no package on both lists", () => {
    expect(allowed.filter((name) => ignored.includes(name))).toEqual([]);
  });
});
