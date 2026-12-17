/**
 * The test set stays frozen, and both sets keep the shape the thesis relies on.
 *
 * The hypothesis in the thesis is checked on the test set only, so a test case
 * that changes silently — reworded, its expectation adjusted after a bad run —
 * would make the result meaningless. This test compares the set against the
 * hash in `data/test-split.lock.json`; updating the lock is the visible,
 * reviewable act that a change requires.
 */

import { describe, expect, it } from "vitest";

import { expectedActions } from "./caseKit";
import { DEV_CASES, EVAL_CASES, TEST_CASES } from "./cases";
import lock from "./data/test-split.lock.json";
import { testSetHash } from "./split";

describe("test split", () => {
  it("matches the frozen hash", () => {
    expect(
      testSetHash(EVAL_CASES),
      "testCases.ts changed. If that is intended, update data/test-split.lock.json and record why in the protocol.",
    ).toBe(lock.sha256);
    expect(TEST_CASES.length).toBe(lock.cases);
  });

  it("is large enough and bilingual", () => {
    expect(TEST_CASES.length).toBeGreaterThanOrEqual(30);
    expect(
      TEST_CASES.filter((c) => c.lang === "bg").length,
    ).toBeGreaterThanOrEqual(15);
    expect(
      TEST_CASES.filter((c) => c.lang === "en").length,
    ).toBeGreaterThanOrEqual(15);
  });

  it("asks every request in both languages", () => {
    const byPair = new Map<string, string[]>();
    for (const c of TEST_CASES) {
      expect(c.pair, `${c.id} has no pair`).toBeDefined();
      byPair.set(c.pair!, [...(byPair.get(c.pair!) ?? []), c.lang]);
    }
    for (const [key, langs] of byPair) {
      expect(langs.sort(), key).toEqual(["bg", "en"]);
    }
  });

  it("gives both languages of a pair the same expectation", () => {
    const first = new Map<string, string>();
    for (const c of TEST_CASES) {
      const expectation = JSON.stringify({
        e: c.expect,
        a: expectedActions(c),
      });
      const seen = first.get(c.pair!);
      if (seen === undefined) first.set(c.pair!, expectation);
      else expect(expectation, c.id).toBe(seen);
    }
  });

  it("shares no message with the development set", () => {
    const dev = new Set(DEV_CASES.map((c) => c.message.trim().toLowerCase()));
    for (const c of TEST_CASES) {
      expect(dev.has(c.message.trim().toLowerCase()), c.id).toBe(false);
    }
  });
});

describe("assignment coverage (3.2)", () => {
  it("has at least 50 requests, with expected results, in Bulgarian and English", () => {
    expect(EVAL_CASES.length).toBeGreaterThanOrEqual(50);
    expect(
      EVAL_CASES.filter((c) => c.lang === "bg").length,
    ).toBeGreaterThanOrEqual(35);
    expect(
      EVAL_CASES.filter((c) => c.lang === "en").length,
    ).toBeGreaterThanOrEqual(35);
  });

  it("points every Bulgarian twin in the development set at a real case", () => {
    const ids = new Set(DEV_CASES.map((c) => c.id));
    for (const c of DEV_CASES.filter((x) => x.pair !== undefined)) {
      expect(ids.has(c.pair!), `${c.id} pairs with unknown ${c.pair!}`).toBe(
        true,
      );
    }
  });

  it("measures document search in both sets", () => {
    const usesDocs = (c: (typeof EVAL_CASES)[number]) =>
      c.expect.toolsUsed?.includes("searchDocuments") ?? false;
    expect(DEV_CASES.some(usesDocs)).toBe(true);
    expect(TEST_CASES.filter(usesDocs).length).toBeGreaterThanOrEqual(2);
  });
});
