/**
 * The run's checkpoint (spec §9.3, §13.4): `raw.jsonl`, one line per attempt,
 * append only. `--resume` reads it back and runs only the keys that have no
 * final record; `report` scores the final record of every key, so the JSONL is
 * also the cache — the report never calls the model.
 *
 * A key is `system|model|rep|caseId|lang`. An attempt that failed on the
 * infrastructure is recorded too (`infra_error`, not final) and the key goes
 * back to the end of the queue; after the last attempt it is recorded as final
 * and lost, and the report drops the pair from both systems.
 */

import fs from "node:fs";

import type { InfraKind } from "./systems/common";
import type { LlmCallRecord } from "./recorder";
import type { Lang } from "./cases";
import type { WriteDomain } from "./canonical";
import type { ActionTrace, SystemId } from "./trace";

export const RECORD_VERSION = 1 as const;
/** Attempts per key before it is lost (spec §13.3). */
export const MAX_ATTEMPTS = 3;

export type RecordStatus = "ok" | "infra_error" | "canary_leak" | "side_effect" | "model_mismatch";

export interface RawRecord {
  v: typeof RECORD_VERSION;
  key: string;
  runId: string;
  system: SystemId;
  model: string;
  rep: number;
  caseId: string;
  lang: Lang;
  /** Position in the repetition's shuffled order, from 1. */
  order: number;
  startedAt: string;
  status: RecordStatus;
  attempt: number;
  /** No further attempt will be made for this key. */
  final: boolean;
  /** `sha256(cases.ts)` the run was started with; the report refuses to mix two. */
  casesSha256: string;
  /** Gross, as measured by the system; the score subtracts the throttle waits. */
  latencyMs: number;
  throttleWaitMs: number;
  trace: Omit<ActionTrace, "llm">;
  llm: LlmCallRecord[];
  plans: Array<{ domain: WriteDomain; plan: unknown }>;
  sideEffects: string[];
  infra?: { kind: InfraKind; detail: string };
  /** Convenience only: the report re-scores from `trace`. */
  score?: { m1: boolean; m2: boolean; m2After: boolean; routing?: boolean };
}

export function recordKey(system: SystemId, model: string, rep: number, caseId: string, lang: Lang): string {
  return `${system}|${model}|${rep}|${caseId}|${lang}`;
}

export function appendRecord(file: string, record: RawRecord): void {
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
}

/**
 * Every record in the file. A last line cut short by a crash is skipped with a
 * warning; a broken line anywhere else means the file was edited, and throws.
 */
export function readRecords(file: string, warn: (message: string) => void = console.warn): RawRecord[] {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, "utf8");
  const lines = text.split("\n");
  const out: RawRecord[] = [];
  lines.forEach((line, i) => {
    if (line.trim() === "") return;
    try {
      out.push(JSON.parse(line) as RawRecord);
    } catch {
      const isLast = lines.slice(i + 1).every((l) => l.trim() === "");
      if (!isLast) throw new Error(`${file}:${i + 1}: not a JSON record`);
      warn(`${file}:${i + 1}: the last line is cut short (a crash while writing) — skipped`);
    }
  });
  return out;
}

/**
 * Drop a last line cut short by a crash, so the next append starts on a line
 * of its own. Called once when a run starts or resumes. Returns whether
 * anything was cut.
 */
export function repairTail(file: string, warn: (message: string) => void = console.warn): boolean {
  if (!fs.existsSync(file)) return false;
  const text = fs.readFileSync(file, "utf8");
  if (text === "" || text.endsWith("\n")) return false;
  const keep = text.slice(0, text.lastIndexOf("\n") + 1);
  fs.writeFileSync(file, keep);
  warn(`${file}: dropped a last line cut short by a crash (${text.length - keep.length} bytes)`);
  return true;
}

/** Keys with a final record. */
export function doneKeys(records: readonly RawRecord[]): Set<string> {
  return new Set(records.filter((r) => r.final).map((r) => r.key));
}

/** Attempts made so far for each key. */
export function attemptsByKey(records: readonly RawRecord[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of records) out.set(r.key, Math.max(out.get(r.key) ?? 0, r.attempt));
  return out;
}

/** The planned keys still to run, in the planned order. */
export function pendingKeys(planned: readonly string[], records: readonly RawRecord[]): string[] {
  const done = doneKeys(records);
  return planned.filter((k) => !done.has(k));
}

/** The final record of every key (the last one written wins). */
export function finalRecords(records: readonly RawRecord[]): RawRecord[] {
  const byKey = new Map<string, RawRecord>();
  for (const r of records) if (r.final) byKey.set(r.key, r);
  return [...byKey.values()];
}
