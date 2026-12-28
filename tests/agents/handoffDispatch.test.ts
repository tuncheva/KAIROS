/**
 * `dispatchHandoffs` runs the specialists exactly as a chat turn does, and with
 * `autoApply: false` it never applies a plan — the evaluation depends on that,
 * since a run must leave the database as it found it.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const a1Draft = vi.fn();
const taskPlannerDraft = vi.fn();
const notesVaultDraft = vi.fn();
const autoApplyTaskPlan = vi.fn();
const autoApplyNotesPlan = vi.fn();

vi.mock("~/server/llm/orchestrator/a1Concierge", () => ({ a1Concierge: { draft: a1Draft } }));
vi.mock("~/server/llm/orchestrator/a2TaskPlanner", () => ({ a2TaskPlanner: { taskPlannerDraft } }));
vi.mock("~/server/llm/orchestrator/a3NotesVault", () => ({ a3NotesVault: { notesVaultDraft } }));
vi.mock("~/server/llm/orchestrator/a4EventsPublisher", () => ({ a4EventsPublisher: {} }));
vi.mock("~/server/llm/orchestrator/a5OrgAdmin", () => ({ a5OrgAdmin: {} }));
vi.mock("~/server/llm/orchestrator/a6ProjectManager", () => ({ a6ProjectManager: {} }));
vi.mock("~/server/llm/orchestrator/autoApply", () => ({ autoApplyTaskPlan, autoApplyNotesPlan }));

const { dispatchHandoffs, runAgentTurn } = await import("~/server/llm/orchestrator/handoff");

const INPUT = { ctx: {} as never, message: "add a task and a note" };
const HANDOFFS = [
  { targetAgent: "task_planner" as const, context: {}, userIntent: "add a task" },
  { targetAgent: "notes_vault" as const, context: {}, userIntent: "add a note" },
];

beforeEach(() => {
  vi.clearAllMocks();
  taskPlannerDraft.mockResolvedValue({ draftId: "a2", plan: { summary: "Task." } });
  notesVaultDraft.mockResolvedValue({ draftId: "a3", plan: { summary: "Note." } });
  autoApplyTaskPlan.mockResolvedValue({ changed: 1 });
  autoApplyNotesPlan.mockResolvedValue({ changed: 1 });
});

const { invalidPlanError } = await import("~/server/llm/orchestrator/shared");

describe("dispatchHandoffs", () => {
  it("passes the specialist the last turns of the conversation, not only A1's paraphrase", async () => {
    const history = [
      { role: "user" as const, content: "Plan the launch of Alpha" },
      {
        role: "assistant" as const,
        content: JSON.stringify({
          intent: { type: "handoff" },
          handoffReplies: [{ agent: "task_planner", questions: ["By which date?"] }],
        }),
      },
      { role: "user" as const, content: "By 14 March" },
    ];

    await dispatchHandoffs({ ...INPUT, conversationHistory: history }, HANDOFFS, {
      autoApply: false,
    });

    const context = (
      taskPlannerDraft.mock.calls[0]![0] as {
        handoffContext: { recentConversation?: Array<{ role: string; text: string }> };
      }
    ).handoffContext;
    expect(context.recentConversation).toEqual([
      { role: "user", text: "Plan the launch of Alpha" },
      // What the specialist asked, read out of the stored turn.
      { role: "assistant", text: "By which date?" },
      { role: "user", text: "By 14 March" },
    ]);
  });

  it("adds no excerpt to a first turn", async () => {
    await dispatchHandoffs(INPUT, HANDOFFS, { autoApply: false });

    expect(
      (taskPlannerDraft.mock.calls[0]![0] as { handoffContext: unknown }).handoffContext,
    ).not.toHaveProperty(
      "recentConversation",
    );
  });

  it("names the failed agent with a code, and keeps the schema detail out of the message", async () => {
    const zodDump = '[{"code":"invalid_type","path":["tasks",0,"title"]}]';
    taskPlannerDraft.mockRejectedValue(invalidPlanError("A2", new Error(zodDump)));

    const { plans, handoffErrors, handoffFailures } = await dispatchHandoffs(INPUT, HANDOFFS, {
      autoApply: false,
    });

    expect(plans.map((p) => p.kind)).toEqual(["notes"]);
    expect(handoffFailures).toEqual([{ agent: "task_planner", code: "AI_FAILED" }]);
    // The log and the evaluation still get the detail…
    expect(handoffErrors[0]).toContain("invalid_type");
    // …but the error a tRPC caller would see says only what happened.
    const err = invalidPlanError("A2", new Error(zodDump));
    expect(err.code).toBe("BAD_REQUEST");
    expect(err.message).not.toContain("invalid_type");
  });

  it("drafts without applying anything when autoApply is false", async () => {
    const { plans, handoffErrors } = await dispatchHandoffs(INPUT, HANDOFFS, { autoApply: false });

    expect(autoApplyTaskPlan).not.toHaveBeenCalled();
    expect(autoApplyNotesPlan).not.toHaveBeenCalled();
    expect(plans.map((p) => [p.kind, p.draftId])).toEqual([
      ["tasks", "a2"],
      ["notes", "a3"],
    ]);
    expect(plans.some((p) => "autoApplied" in p)).toBe(false);
    expect(handoffErrors).toEqual([]);
  });

  it("keeps auto-apply as configured by default", async () => {
    const { plans } = await dispatchHandoffs(INPUT, HANDOFFS);

    expect(autoApplyTaskPlan).toHaveBeenCalledTimes(1);
    expect(autoApplyNotesPlan).toHaveBeenCalledTimes(1);
    expect(plans.every((p) => "autoApplied" in p)).toBe(true);
  });

  it("is what a chat turn runs, with the same default", async () => {
    a1Draft.mockResolvedValue({
      draftId: "a1",
      outputJson: { intent: { type: "handoff", scope: {} }, handoffs: HANDOFFS },
    });

    const turn = await runAgentTurn(INPUT);

    expect(turn.plans.map((p) => p.kind)).toEqual(["tasks", "notes"]);
    expect(turn.plan?.kind).toBe("tasks");
    expect(autoApplyTaskPlan).toHaveBeenCalledTimes(1);
  });
});
