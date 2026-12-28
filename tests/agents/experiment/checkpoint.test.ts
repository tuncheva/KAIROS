/**
 * The checkpoint (spec §11.1): append, read back, resume; a last line cut short
 * by a crash is skipped with a warning.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  appendRecord,
  attemptsByKey,
  doneKeys,
  finalRecords,
  pendingKeys,
  readRecords,
  recordKey,
  repairTail,
  type RawRecord,
} from "./checkpoint";

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-"));
  file = path.join(dir, "raw.jsonl");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function rec(caseId: string, over: Partial<RawRecord> = {}): RawRecord {
  const key = recordKey("mas", "m", 1, caseId, "bg");
  return {
    v: 1,
    key,
    runId: "r",
    system: "mas",
    model: "m",
    rep: 1,
    caseId,
    lang: "bg",
    order: 1,
    startedAt: "2027-01-10T09:00:00.000Z",
    status: "ok",
    attempt: 1,
    final: true,
    casesSha256: "abc",
    latencyMs: 10,
    throttleWaitMs: 0,
    trace: {
      system: "mas",
      finalIntent: "answer",
      finalFirstPass: true,
      finalValid: true,
      toolCalls: [],
      drafts: [],
      exhausted: false,
      answerText: "",
    },
    llm: [],
    plans: [],
    sideEffects: [],
    ...over,
  };
}

describe("checkpoint", () => {
  it("builds keys as system|model|rep|caseId|lang", () => {
    expect(recordKey("single", "gemini-x", 2, "tasks.reassign", "en")).toBe("single|gemini-x|2|tasks.reassign|en");
  });

  it("appends and reads back in order", () => {
    appendRecord(file, rec("a"));
    appendRecord(file, rec("b"));
    expect(readRecords(file).map((r) => r.caseId)).toEqual(["a", "b"]);
    expect(readRecords(path.join(dir, "missing.jsonl"))).toEqual([]);
  });

  it("resumes: only keys without a final record are pending, in the planned order", () => {
    appendRecord(file, rec("a"));
    appendRecord(file, rec("b", { status: "infra_error", final: false }));
    const planned = ["a", "b", "c"].map((id) => recordKey("mas", "m", 1, id, "bg"));
    const records = readRecords(file);
    expect(pendingKeys(planned, records)).toEqual([planned[1], planned[2]]);
    expect(doneKeys(records)).toEqual(new Set([planned[0]]));

    appendRecord(file, rec("b", { attempt: 2 }));
    expect(pendingKeys(planned, readRecords(file))).toEqual([planned[2]]);
    expect(attemptsByKey(readRecords(file)).get(planned[1]!)).toBe(2);
  });

  it("skips a last line cut short, with a warning", () => {
    appendRecord(file, rec("a"));
    fs.appendFileSync(file, '{"v":1,"key":"mas|m|1|b|bg","sta');
    const warn = vi.fn();
    expect(readRecords(file, warn).map((r) => r.caseId)).toEqual(["a"]);
    expect(warn).toHaveBeenCalledOnce();
    // The next append starts a fresh line after the cut one, which is then not the last.
    fs.appendFileSync(file, "\n");
    appendRecord(file, rec("c"));
    expect(() => readRecords(file, warn)).toThrow(/not a JSON record/);
  });

  it("repairs a cut tail before a resume appends", () => {
    appendRecord(file, rec("a"));
    fs.appendFileSync(file, '{"v":1,"key":"mas|m|1|b|bg","sta');
    const warn = vi.fn();
    expect(repairTail(file, warn)).toBe(true);
    appendRecord(file, rec("c"));
    expect(readRecords(file, warn).map((r) => r.caseId)).toEqual(["a", "c"]);
    expect(repairTail(file, warn)).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("takes the last final record of a key", () => {
    appendRecord(file, rec("a", { latencyMs: 1 }));
    appendRecord(file, rec("a", { latencyMs: 2 }));
    appendRecord(file, rec("b", { final: false, status: "infra_error" }));
    expect(finalRecords(readRecords(file)).map((r) => [r.caseId, r.latencyMs])).toEqual([["a", 2]]);
  });
});
