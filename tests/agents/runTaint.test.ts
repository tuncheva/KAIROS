/**
 * ADR-0012: a run that read other users' public content or a fetched document
 * applies nothing on its own, and a memory write after reading anything the
 * user did not write waits for the user's confirmation.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/env", () => ({ env: { AI_RATE_LIMIT: 50 } }));

const a1Draft = vi.fn();
const taskPlannerDraft = vi.fn();
const autoApplyTaskPlan = vi.fn();

vi.mock("~/server/llm/orchestrator/a1Concierge", () => ({ a1Concierge: { draft: a1Draft } }));
vi.mock("~/server/llm/orchestrator/a2TaskPlanner", () => ({ a2TaskPlanner: { taskPlannerDraft } }));
vi.mock("~/server/llm/orchestrator/a3NotesVault", () => ({ a3NotesVault: {} }));
vi.mock("~/server/llm/orchestrator/a4EventsPublisher", () => ({ a4EventsPublisher: {} }));
vi.mock("~/server/llm/orchestrator/a5OrgAdmin", () => ({ a5OrgAdmin: {} }));
vi.mock("~/server/llm/orchestrator/a6ProjectManager", () => ({ a6ProjectManager: {} }));
vi.mock("~/server/llm/orchestrator/autoApply", () => ({
  autoApplyTaskPlan,
  autoApplyNotesPlan: vi.fn(),
}));

const { noteToolRead, withRunTaint, mayAutoApplyInRun, mayWriteMemoryInRun } = await import(
  "~/server/llm/core/runTaint"
);
const { runAgentTurn } = await import("~/server/llm/orchestrator/handoff");

const A1_HANDS_OFF = {
  draftId: "a1",
  outputJson: {
    intent: { type: "handoff", scope: {} },
    handoffs: [{ targetAgent: "task_planner", context: {}, userIntent: "add a task" }],
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  taskPlannerDraft.mockResolvedValue({ draftId: "a2", plan: { summary: "Task." } });
  autoApplyTaskPlan.mockResolvedValue({ changed: 1 });
});

describe("run taint", () => {
  it("records nothing and refuses nothing outside a run", () => {
    noteToolRead("searchDocuments");
    expect(mayAutoApplyInRun()).toBe(true);
    expect(mayWriteMemoryInRun()).toBe(true);
  });

  it("keeps auto-apply after reading teammates' tasks, but not memory", async () => {
    await withRunTaint(async () => {
      noteToolRead("listTasks");
      expect(mayAutoApplyInRun()).toBe(true);
      expect(mayWriteMemoryInRun()).toBe(false);
    });
  });

  it("stops auto-apply after a public event or a fetched document", async () => {
    for (const tool of ["listEventsPublic", "searchDocuments", "searchWorkspace"]) {
      await withRunTaint(async () => {
        noteToolRead(tool);
        expect(mayAutoApplyInRun(), tool).toBe(false);
      });
    }
  });

  it("lets memory be written when the turn read only the user's own rows", async () => {
    await withRunTaint(async () => {
      noteToolRead("getSessionContext");
      noteToolRead("listReminders");
      expect(mayWriteMemoryInRun()).toBe(true);
    });
  });
});

describe("a turn that read a fetched document", () => {
  it("drafts the small plan without applying it", async () => {
    a1Draft.mockImplementation(async () => {
      // A1's tool loop read a document during the turn.
      noteToolRead("searchDocuments");
      return A1_HANDS_OFF;
    });

    const result = await runAgentTurn({ ctx: {} as never, message: "add a task from the doc" });

    expect(autoApplyTaskPlan).not.toHaveBeenCalled();
    expect(result.plans[0]).not.toHaveProperty("autoApplied");
  });

  it("still applies it when nothing untrusted was read", async () => {
    a1Draft.mockImplementation(async () => {
      noteToolRead("listTasks");
      return A1_HANDS_OFF;
    });

    const result = await runAgentTurn({ ctx: {} as never, message: "add a task" });

    expect(autoApplyTaskPlan).toHaveBeenCalledTimes(1);
    expect(result.plans[0]).toHaveProperty("autoApplied");
  });
});
