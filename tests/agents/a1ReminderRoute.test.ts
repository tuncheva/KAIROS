import { describe, it, expect } from "vitest";

import { getA1SystemPrompt } from "~/server/llm/prompts/a1Prompts";
import type { A1ContextPack } from "~/server/llm/context/a1ContextBuilder";
import { AGENTS } from "~/server/llm/agents/registry";

const context: A1ContextPack = {
  session: { userId: "u1", name: "Alice", activeOrganizationId: 1 },
  projects: [],
  scopedProjectId: null,
  locale: "en",
  memory: [],
  now: new Date().toISOString(),
};

/** "Remind me" has one path: the assistant's own reminder tool, not a task. */
describe("A1 reminders", () => {
  const prompt = getA1SystemPrompt(context);
  const lines = prompt.split("\n");

  it("routes 'remind me' to scheduleReminder only", () => {
    const remindLines = lines.filter((l) => /remind me/i.test(l));
    expect(remindLines.length).toBeGreaterThan(0);
    for (const line of remindLines) {
      expect(line).toContain("scheduleReminder");
      expect(line).not.toContain("`task_planner`");
    }
  });

  it("does not call itself unable to write", () => {
    expect(prompt).not.toContain("You cannot change workspace data");
    expect(prompt).toContain("personal memory");
    const a1 = AGENTS.find((a) => a.id === "workspace_concierge")!;
    expect(a1.description).not.toMatch(/reads only/i);
    expect(a1.description).toMatch(/reminders/);
  });
});
