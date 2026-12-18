/**
 * Writes the comparison summary from the stored runs: per model, single against
 * multi with intervals and the McNemar test, the language gap, the failure
 * classes, and the default-model choice by the rule fixed in protocol.md.
 *
 * Reads docs/diploma/evals/compare/<model>/{single,multi}-<split>.json and
 * writes docs/diploma/evals/summary-<date>-<split>.md, plus a .json with the
 * same numbers for the charts. Run: pnpm eval:summary (EVAL_SPLIT=dev for the
 * development set). Model calls: none.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  summaryMarkdown,
  type RunFile,
  type SummaryModel,
} from "../tests/agents/evals/report";

const root = process.cwd();
const dir = path.join(root, "docs/diploma/evals");
const split = process.env.EVAL_SPLIT ?? "test";
const date = new Date().toISOString().slice(0, 10);

const { models } = JSON.parse(
  readFileSync(path.join(dir, "models.json"), "utf8"),
) as {
  models: Array<{ id: string; label: string; personalDataAllowed: boolean }>;
};

const read = (id: string, mode: string): RunFile | undefined => {
  const file = path.join(dir, "compare", id, `${mode}-${split}.json`);
  return existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as RunFile)
    : undefined;
};

const entries: SummaryModel[] = models.map((m) => ({
  ...m,
  single: read(m.id, "single"),
  multi: read(m.id, "multi"),
}));

const { markdown, data } = summaryMarkdown({ date, split, models: entries });
const base = path.join(dir, `summary-${date}-${split}`);
writeFileSync(`${base}.md`, markdown);
writeFileSync(`${base}.json`, `${JSON.stringify(data, null, 2)}\n`);
console.log(`summary: ${path.relative(root, base)}.md`);
