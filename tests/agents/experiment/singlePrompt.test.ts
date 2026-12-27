/**
 * The single agent's system prompt (spec §2.2): A1's prompt with the routing
 * taken out. Built from the real `getA1SystemPrompt`, so a change to A1's
 * prompt either carries over or breaks this test — the baseline cannot drift
 * silently from the system it is compared with.
 */

import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { A1ContextPack } from "~/server/llm/context/a1ContextBuilder";
import { getA1SystemPrompt } from "~/server/llm/prompts/a1Prompts";

import { DRAFT_TOOL_NAMES } from "./canonical";
import { buildSinglePrompt, PROPOSING_SECTION, SECTION } from "./systems/singlePrompt";
import { ruleAnchor, SINGLE_RULES } from "./systems/singleRules";

const PACK: A1ContextPack = {
  session: { userId: "u-desi", email: null, name: "Деси Петрова", activeOrganizationId: 1 },
  projects: [{ id: 4, title: "Фестивал на науката 2027", status: "active" }],
  scopedProjectId: null,
  locale: "bg",
  memory: [],
  now: "2027-02-15T08:00:00.000Z",
};

const MESSAGES = ["Какво имам да свърша тази седмица?", "Move the venue booking task to Ivan."];

/** The body of a `## ` section, up to the next `## ` heading. */
function section(prompt: string, heading: string): string {
  const i = prompt.indexOf(heading);
  if (i < 0) return "";
  const j = prompt.indexOf("\n## ", i + heading.length);
  return prompt.slice(i, j < 0 ? undefined : j);
}

describe("buildSinglePrompt", () => {
  for (const message of MESSAGES) {
    const a1 = getA1SystemPrompt(PACK, message);
    const single = buildSinglePrompt(PACK, message);

    it(`never mentions a handoff or a specialist (${message.slice(0, 20)}…)`, () => {
      expect(single).not.toMatch(/handoff/i);
      expect(single).not.toMatch(/task_planner|notes_vault|events_publisher|org_admin|project_manager/);
      expect(single).not.toContain(SECTION.handingOff);
    });

    it("names every draft tool and the reminder rule", () => {
      expect(single).toContain(PROPOSING_SECTION.trim());
      for (const tool of DRAFT_TOOL_NAMES) expect(single).toContain(`\`${tool}\``);
      expect(single).toContain("`scheduleReminder`, not a task");
    });

    it("keeps A1's other sections byte for byte", () => {
      for (const heading of [
        "## Looking things up",
        "## Answering",
        "## Asking instead of guessing",
        SECTION.remembering,
        "## Scope",
        "## Workspace",
      ]) {
        const kept = section(a1, heading);
        expect(kept.length, heading).toBeGreaterThan(0);
        expect(section(single, heading)).toBe(kept);
      }
    });

    it("offers only answer and clarify as the final intent", () => {
      const output = section(single, SECTION.output);
      expect(output).toContain('"type": "answer" | "clarify"');
      expect(output).toContain('Exactly one of "answer" or "clarify" is present');
    });

    it("stays at least 80 % of A1's length", () => {
      expect(single.length).toBeGreaterThanOrEqual(0.8 * a1.length);
    });
  }
});

describe("the specialists' hard rules carried into the draft tools", () => {
  const PROMPTS = path.resolve(__dirname, "../../../src/server/llm/prompts");

  for (const [domain, rules] of Object.entries(SINGLE_RULES)) {
    for (const rule of rules) {
      it(`${domain}: ${rule.source} still says what the draft tool carries`, () => {
        const [file, line] = rule.source.split(":") as [string, string];
        // The prompts are template literals: a backtick in them is written \`.
        const lines = fs.readFileSync(path.join(PROMPTS, file), "utf8").replaceAll("\\`", "`").split("\n");
        expect(lines[Number(line) - 1]).toContain(ruleAnchor(rule));
      });
    }
  }
});
