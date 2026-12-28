/**
 * `runA1Turn`'s two evaluation-only inputs. Unset — the product's path — the
 * turn is built exactly as before; set, they replace the system prompt and the
 * tool list and nothing else, so the single-agent baseline runs through the same
 * loop, message order and parser as the real concierge.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const loopCalls: Array<Record<string, unknown>> = [];

vi.mock("~/server/llm/core/toolLoop", () => ({
  runToolLoop: (opts: Record<string, unknown>) => {
    loopCalls.push(opts);
    return Promise.resolve({
      content: "{}",
      messages: [],
      iterations: 1,
      toolCallsMade: [],
      usage: { promptTokens: 0, completionTokens: 0 },
      exhausted: false,
    });
  },
}));
vi.mock("~/server/llm/core/jsonRepair", () => ({
  parseAndValidate: vi.fn(async () => ({ success: true, data: {}, repairCount: 0 })),
}));

const { runA1Turn } = await import("~/server/llm/orchestrator/a1Concierge");
const { getA1SystemPrompt } = await import("~/server/llm/prompts/a1Prompts");
const { toolDefinitionsFor } = await import("~/server/llm/tools/a1/toolDefinitions");
const { a1WorkspaceConciergeProfile } = await import("~/server/llm/profiles/a1WorkspaceConcierge");

const PACK = {
  session: { userId: "u1", name: "Mira", activeOrganizationId: null },
  locale: "en",
  memory: [],
  projects: [],
  organizations: [],
  now: "2026-12-27T09:00:00.000Z",
} as never;

const base = { ctx: {} as never, userId: "u1", contextPack: PACK, message: "What is due today?" };

beforeEach(() => {
  loopCalls.length = 0;
});

describe("runA1Turn overrides", () => {
  it("builds the concierge's own prompt and tools when none are given", async () => {
    await runA1Turn(base);

    const call = loopCalls[0]!;
    const messages = call.messages as Array<{ role: string; content: string }>;
    expect(messages[0]).toEqual({ role: "system", content: getA1SystemPrompt(PACK, base.message) });
    expect(call.tools).toEqual(toolDefinitionsFor(a1WorkspaceConciergeProfile.draftToolAllowlist));
  });

  it("uses the given system prompt and tools instead, keeping the rest of the turn", async () => {
    const tools = [
      { name: "draftTaskPlan", description: "Draft.", parameters: { type: "object", properties: {} } },
    ];
    await runA1Turn({ ...base, systemPrompt: "Single-agent baseline.", tools });

    const call = loopCalls[0]!;
    const messages = call.messages as Array<{ role: string; content: string }>;
    expect(messages[0]).toEqual({ role: "system", content: "Single-agent baseline." });
    expect(messages.at(-1)).toEqual({ role: "user", content: base.message });
    expect(call.tools).toBe(tools);
    expect(call.purpose).toBe("a1.draft");
  });
});
