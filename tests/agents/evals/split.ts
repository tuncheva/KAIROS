/**
 * The fingerprint of the frozen test set.
 *
 * A sha256 over every test case's content, keys sorted, so the hash changes
 * when and only when a case changes. `data/test-split.lock.json` stores it;
 * `testSplit.test.ts` compares; the data card prints it for the thesis.
 */

import { createHash } from "node:crypto";

import type { EvalCase } from "./caseKit";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

export function testSetHash(cases: readonly EvalCase[]): string {
  const testCases = cases.filter((c) => c.split === "test");
  return createHash("sha256")
    .update(JSON.stringify(canonical(testCases)))
    .digest("hex");
}
