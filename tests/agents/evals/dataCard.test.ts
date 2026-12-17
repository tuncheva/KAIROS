/** The data card in docs/diploma/evals/ matches the data it describes. */

import { readFileSync } from "node:fs";
import path from "node:path";

import { expect, it } from "vitest";

import { EVAL_CASES } from "./cases";
import { renderDataCard } from "./dataCard";

it("data-card.md is up to date (run `pnpm eval:data-card`)", () => {
  const file = readFileSync(
    path.resolve(process.cwd(), "docs/diploma/evals/data-card.md"),
    "utf8",
  );
  expect(file).toBe(renderDataCard(EVAL_CASES));
});
