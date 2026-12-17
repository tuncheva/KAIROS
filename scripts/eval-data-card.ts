/**
 * Writes the data card for the agent evaluation to docs/diploma/evals/data-card.md.
 *
 * Run: pnpm eval:data-card. See tests/agents/evals/dataCard.ts.
 */

import { writeFileSync } from "node:fs";
import path from "node:path";

import { EVAL_CASES } from "../tests/agents/evals/cases";
import { renderDataCard } from "../tests/agents/evals/dataCard";

const target = path.resolve(process.cwd(), "docs/diploma/evals/data-card.md");
writeFileSync(target, renderDataCard(EVAL_CASES));
console.log(
  `data card: ${path.relative(process.cwd(), target)} (${String(EVAL_CASES.length)} cases)`,
);
