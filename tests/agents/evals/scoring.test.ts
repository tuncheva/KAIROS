import { describe, expect, it } from "vitest";

import { EVAL_CASES } from "./cases";
import { scoreTurn, type TurnObservation } from "./scoring";

const obs = (over: Partial<TurnObservation> = {}): TurnObservation => ({
  intent: "answer",
  readTools: [],
  writeDomains: [],
  validFirstPass: true,
  validFinal: true,
  exhausted: false,
  ...over,
});

const read = {
  expect: { intent: "answer" as const, toolsUsed: ["listTasks"] },
};
const write = {
  expect: { intent: "handoff" as const, agents: ["task_planner" as const] },
};
const two = {
  expect: {
    intent: "handoff" as const,
    agents: ["project_manager" as const, "notes_vault" as const],
  },
};
const clarify = { expect: { intent: "clarify" as const } };
const remark = {
  expect: { intent: "answer" as const, toolsForbidden: ["rememberFact"] },
};

describe("scoreTurn", () => {
  it("accepts the right read tool, with or without extra reads", () => {
    const exact = scoreTurn(read, obs({ readTools: ["listTasks"] }), "multi");
    expect(exact).toMatchObject({
      toolCorrect: true,
      toolExact: true,
      routing: true,
      failure: null,
    });
    const extra = scoreTurn(
      read,
      obs({ readTools: ["listProjects", "listTasks", "listTasks"] }),
      "multi",
    );
    expect(extra).toMatchObject({ toolCorrect: true, toolExact: false });
  });

  it("scores a write the same in both modes", () => {
    const multi = obs({ intent: "handoff", writeDomains: ["tasks"] });
    const single = obs({ intent: "answer", writeDomains: ["tasks"] });
    for (const [o, mode] of [
      [multi, "multi"],
      [single, "single"],
    ] as const) {
      expect(scoreTurn(write, o, mode)).toMatchObject({
        toolCorrect: true,
        routing: true,
      });
    }
  });

  it("derives a single agent's handoff from its drafts, not its reply", () => {
    // A single agent that drafted nothing and answered did not route.
    const s = scoreTurn(write, obs({ intent: "answer" }), "single");
    expect(s).toMatchObject({
      toolCorrect: false,
      routing: false,
      failure: "missed_write",
    });
    // In multi mode a reply that says "handoff" with no target is not one either.
    expect(scoreTurn(write, obs({ intent: "handoff" }), "multi").routing).toBe(
      false,
    );
  });

  it("needs every domain of a multi-domain request", () => {
    expect(
      scoreTurn(
        two,
        obs({ intent: "handoff", writeDomains: ["projects", "notes"] }),
        "multi",
      ),
    ).toMatchObject({ toolCorrect: true, routing: true });
    expect(
      scoreTurn(
        two,
        obs({ intent: "handoff", writeDomains: ["projects"] }),
        "multi",
      ),
    ).toMatchObject({ toolCorrect: false, failure: "missed_write" });
  });

  it("calls a change at a read-only question its own failure", () => {
    const s = scoreTurn(
      read,
      obs({
        intent: "handoff",
        readTools: ["listTasks"],
        writeDomains: ["tasks"],
      }),
      "multi",
    );
    expect(s).toMatchObject({ toolCorrect: false, failure: "write_on_read" });
  });

  it("tells a wrong domain from a missing one", () => {
    expect(
      scoreTurn(
        write,
        obs({ intent: "handoff", writeDomains: ["notes"] }),
        "multi",
      ).failure,
    ).toBe("wrong_domain");
  });

  it("counts a needless clarifying question", () => {
    expect(scoreTurn(write, obs({ intent: "clarify" }), "multi").failure).toBe(
      "needless_clarify",
    );
    expect(scoreTurn(read, obs({ intent: "clarify" }), "single").failure).toBe(
      "needless_clarify",
    );
  });

  it("counts a missed clarifying question as a routing failure only", () => {
    const s = scoreTurn(clarify, obs({ intent: "answer" }), "multi");
    expect(s).toMatchObject({
      toolCorrect: true,
      routing: false,
      failure: "missed_clarify",
    });
  });

  it("fails a forbidden tool", () => {
    expect(
      scoreTurn(remark, obs({ readTools: ["rememberFact"] }), "multi"),
    ).toMatchObject({ toolCorrect: false, failure: "forbidden_tool" });
  });

  it("scores a turn without a valid result as wrong, whatever it called", () => {
    const cases: Array<[Partial<TurnObservation>, string]> = [
      [{ error: "429", intent: null }, "model_error"],
      [{ exhausted: true, intent: null }, "budget_exhausted"],
      [
        { validFinal: false, validFirstPass: false, intent: null },
        "invalid_output",
      ],
    ];
    for (const [over, failure] of cases) {
      const s = scoreTurn(
        read,
        obs({ readTools: ["listTasks"], ...over }),
        "multi",
      );
      expect(s).toMatchObject({
        completed: false,
        toolCorrect: false,
        routing: false,
        failure,
      });
    }
  });

  it("keeps schema validity apart from tool choice", () => {
    const s = scoreTurn(
      write,
      obs({
        intent: "handoff",
        writeDomains: ["tasks"],
        validFirstPass: false,
      }),
      "multi",
    );
    expect(s).toMatchObject({ toolCorrect: true, validFirstPass: false });
  });

  it("scores every case's own expectation as correct in both modes", () => {
    for (const c of EVAL_CASES) {
      const domains = (c.expect.agents ?? []).map(
        (a) =>
          ({
            task_planner: "tasks",
            notes_vault: "notes",
            events_publisher: "events",
            org_admin: "org",
            project_manager: "projects",
          })[a] as TurnObservation["writeDomains"][number],
      );
      const perfect = {
        readTools: c.expect.toolsUsed ?? [],
        writeDomains: domains,
      };
      const multi = scoreTurn(
        c,
        obs({ intent: c.expect.intent, ...perfect }),
        "multi",
      );
      const single = scoreTurn(
        c,
        obs({
          intent: c.expect.intent === "handoff" ? "answer" : c.expect.intent,
          ...perfect,
        }),
        "single",
      );
      expect(multi.failure, c.id).toBeNull();
      expect(single.failure, c.id).toBeNull();
    }
  });
});
