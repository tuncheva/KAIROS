/**
 * The single-agent baseline (thesis 3.3), offline.
 *
 * The model is replaced by scripted turns, so these tests check our half: the
 * prompt differs from A1's only where delegation was, the draft tools take the
 * specialists' schemas, valid drafts are recorded and invalid ones are not, and
 * nothing is applied. The model's half is measured by the live comparison eval.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as ModelClient from "~/server/llm/core/modelClient";

vi.mock("~/env", () => ({ env: {} }));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/security/rateLimit", () => ({
  recordExtraAiCall: async () => undefined,
}));

const chatCompletion = vi.fn();
vi.mock("~/server/llm/core/modelClient", async (importOriginal) => ({
  ...(await importOriginal<typeof ModelClient>()),
  chatCompletion,
}));

const {
  DRAFT_TOOL_NAMES,
  DRAFT_TOOLS,
  draftToolDefinitions,
  getSingleAgentSystemPrompt,
  runSingleAgentTurn,
} = await import("~/server/llm/baseline/singleAgent");
const { getA1SystemPrompt } = await import("~/server/llm/prompts/a1Prompts");
const { a1ContextPack, FAKE_CTX, stubA1Registry, EVAL_USER_ID } = await import(
  "./evals/workspace"
);

function toolTurn(calls: Array<{ name: string; args: unknown }>) {
  return {
    content: "",
    toolCalls: calls.map((c, i) => ({
      id: `call_${String(i)}`,
      name: c.name,
      arguments: JSON.stringify(c.args),
    })),
    finishReason: "tool_calls",
    model: "test-model",
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
  };
}

function answerTurn(output: unknown) {
  return {
    content: JSON.stringify(output),
    toolCalls: [],
    finishReason: "stop",
    model: "test-model",
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
  };
}

const ANSWER = {
  intent: { type: "answer", scope: {} },
  answer: { summary: "Drafted for your review." },
};

const TASK_PLAN = {
  agentId: "task_planner",
  creates: [{ title: "Proofread the privacy policy page", projectId: 2 }],
};
const NOTE_DRAFT = {
  agentId: "notes_vault",
  operations: [
    { type: "create", content: "Internal Tools moved to the platform team." },
  ],
  summary: "One new note.",
};
const PROJECT_DRAFT = {
  summary: "Archive Internal Tools.",
  archives: [
    {
      projectId: 3,
      projectTitle: "Internal Tools",
      rationale: "Moved to the platform team.",
    },
  ],
};

function turn(message: string) {
  return runSingleAgentTurn({
    ctx: FAKE_CTX,
    userId: EVAL_USER_ID,
    contextPack: a1ContextPack(),
    message,
    readRegistry: stubA1Registry([]),
  });
}

beforeEach(() => chatCompletion.mockReset());

describe("single-agent prompt", () => {
  const context = a1ContextPack();
  const a1 = getA1SystemPrompt(context, "hi");
  const single = getSingleAgentSystemPrompt(context, "hi");

  it("is A1's prompt, word for word, up to the handoff section", () => {
    const cut = a1.indexOf("## Handing off write operations");
    expect(cut).toBeGreaterThan(0);
    expect(single.slice(0, cut)).toBe(a1.slice(0, cut));
  });

  it("keeps A1's memory, scope, language and workspace sections", () => {
    const from = a1.indexOf("## Remembering");
    const to = a1.indexOf("## Output");
    expect(single).toContain(a1.slice(from, to));
  });

  it("drafts instead of handing off", () => {
    expect(single).toContain("## Making changes");
    for (const name of DRAFT_TOOL_NAMES)
      expect(single).toContain(`\`${name}\``);
    expect(single).not.toContain("## Handing off write operations");
    expect(single).not.toContain('"handoffs');
    expect(single).not.toContain("targetAgent");
    expect(single).not.toContain("handoffReplies");
  });
});

describe("draft tools", () => {
  const definitions = draftToolDefinitions();

  it("covers each of the five specialists once", () => {
    expect(definitions.map((d) => d.name).sort()).toEqual(
      [...DRAFT_TOOL_NAMES].sort(),
    );
    expect(new Set(Object.values(DRAFT_TOOLS).map((t) => t.domain)).size).toBe(
      5,
    );
    expect(
      Object.values(DRAFT_TOOLS)
        .map((t) => t.replaces)
        .sort(),
    ).toEqual([
      "events_publisher",
      "notes_vault",
      "org_admin",
      "project_manager",
      "task_planner",
    ]);
  });

  it("describes each schema as an inline JSON object schema", () => {
    for (const d of definitions) {
      expect(d.parameters.type, d.name).toBe("object");
      expect(
        Object.keys(d.parameters.properties as object).length,
        d.name,
      ).toBeGreaterThan(0);
      expect(JSON.stringify(d.parameters), d.name).not.toContain("$ref");
    }
  });

  it("accepts a valid draft for every specialist", () => {
    const samples = {
      draftTaskPlan: TASK_PLAN,
      draftNotesChange: NOTE_DRAFT,
      draftEventChange: {
        agentId: "events_publisher",
        summary: "One event.",
        creates: [
          {
            title: "Festival opening",
            description: "Opening of the autumn festival.",
            eventDate: "2026-10-10T07:00:00.000Z",
            region: "varna",
            clientRequestId: "festival-opening",
          },
        ],
      },
      draftOrgChange: {
        summary: "Invite one person.",
        invites: [
          {
            organizationId: 1,
            email: "new.person@example.com",
            rationale: "Asked by the user.",
          },
        ],
      },
      draftProjectChange: PROJECT_DRAFT,
    };
    for (const name of DRAFT_TOOL_NAMES) {
      const result = DRAFT_TOOLS[name].schema.safeParse(samples[name]);
      expect(
        result.success,
        `${name}: ${JSON.stringify(result.error?.issues ?? [])}`,
      ).toBe(true);
    }
  });
});

describe("runSingleAgentTurn", () => {
  it("records a valid draft and answers with A1's schema", async () => {
    chatCompletion
      .mockResolvedValueOnce(
        toolTurn([{ name: "draftTaskPlan", args: TASK_PLAN }]),
      )
      .mockResolvedValueOnce(answerTurn(ANSWER));

    const outcome = await turn(
      "Add a task to proofread the privacy policy page",
    );

    expect(outcome.drafts.map((d) => d.domain)).toEqual(["tasks"]);
    expect(outcome.parsed?.success).toBe(true);
    expect(outcome.loop.toolCallsMade).toEqual([
      expect.objectContaining({ name: "draftTaskPlan", ok: true }),
    ]);
  });

  it("drafts one change per domain when a request spans two", async () => {
    chatCompletion
      .mockResolvedValueOnce(
        toolTurn([
          { name: "draftProjectChange", args: PROJECT_DRAFT },
          { name: "draftNotesChange", args: NOTE_DRAFT },
        ]),
      )
      .mockResolvedValueOnce(answerTurn(ANSWER));

    const outcome = await turn("Archive Internal Tools and note why");

    expect(outcome.drafts.map((d) => d.domain).sort()).toEqual([
      "notes",
      "projects",
    ]);
  });

  it("returns an invalid draft to the model as an error and does not record it", async () => {
    chatCompletion
      .mockResolvedValueOnce(
        toolTurn([
          {
            name: "draftNotesChange",
            args: { agentId: "notes_vault", operations: [] },
          },
        ]),
      )
      .mockResolvedValueOnce(
        toolTurn([{ name: "draftNotesChange", args: NOTE_DRAFT }]),
      )
      .mockResolvedValueOnce(answerTurn(ANSWER));

    const outcome = await turn("Save a note");

    expect(outcome.loop.toolCallsMade.map((c) => c.ok)).toEqual([false, true]);
    expect(outcome.drafts).toHaveLength(1);
    // The model saw why its first draft was refused.
    const secondRequest = chatCompletion.mock.calls[1]![0] as {
      messages: Array<{ role: string; content: string | null }>;
    };
    expect(
      secondRequest.messages.some(
        (m) =>
          m.role === "tool" && String(m.content).includes("invalid arguments"),
      ),
    ).toBe(true);
  });

  it("reads with the same tools A1 has", async () => {
    chatCompletion
      .mockResolvedValueOnce(
        toolTurn([{ name: "listTasks", args: { projectId: 2 } }]),
      )
      .mockResolvedValueOnce(answerTurn(ANSWER));

    const outcome = await turn("Which tasks in Website are overdue?");

    expect(outcome.drafts).toEqual([]);
    expect(outcome.loop.toolCallsMade).toEqual([
      expect.objectContaining({ name: "listTasks", ok: true }),
    ]);
    const request = chatCompletion.mock.calls[0]![0] as {
      tools: Array<{ name: string }>;
    };
    expect(request.tools).toHaveLength(26 + 5);
  });
});
