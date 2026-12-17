/**
 * The single-agent baseline stays out of the product.
 *
 * It exists to be measured against the multi-agent system (thesis 3.3). If a
 * route or a router imported it, users could reach an agent whose drafts are
 * never confirmed, applied or undone through the normal lifecycle.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { expect, it } from "vitest";

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

it("is imported by nothing under src/ except itself", () => {
  const root = path.resolve(process.cwd(), "src");
  const own = path.join(root, "server/llm/baseline");
  const offenders = sourceFiles(root)
    .filter((f) => !f.startsWith(own))
    .filter((f) => readFileSync(f, "utf8").includes("llm/baseline"))
    .map((f) => path.relative(process.cwd(), f));
  expect(offenders).toEqual([]);
});
