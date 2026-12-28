/**
 * The case set keeps its own rules, and its names are the product's names: the
 * A1 tools come from the real allowlist and tool definitions, the agents from
 * `TargetAgentSchema`. A renamed tool breaks this test instead of quietly never
 * matching in the scorer.
 */

import { describe, expect, it } from "vitest";

import { a1WorkspaceConciergeProfile } from "~/server/llm/profiles/a1WorkspaceConcierge";
import { TargetAgentSchema } from "~/server/llm/schemas/a1WorkspaceConciergeSchemas";
import { toolDefinitionsFor } from "~/server/llm/tools/a1/toolDefinitions";

import {
  A1_WRITE_TOOLS,
  CONTEXT_TOOL_NAMES,
  DESTRUCTIVE_OPS,
  DOMAIN_AGENT,
  DOMAIN_DRAFT_TOOL,
  DRAFT_TOOL_DOMAIN,
  OP_KINDS,
  SA_EQUIVALENTS,
  WRITE_DOMAINS,
  canonicalName,
  isQuestionsOnly,
  opDomain,
  planOps,
  satisfiesGroup,
} from "./canonical";
import {
  EXPERIMENT_CASES,
  analysedCases,
  checkCases,
  distribution,
  pilotCases,
  singleDomain,
  type ExperimentCase,
} from "./cases";

const A1_TOOLS = new Set<string>(a1WorkspaceConciergeProfile.draftToolAllowlist);
const KNOWN = new Set<string>([...A1_TOOLS, ...WRITE_DOMAINS.map((d) => `draft:${d}`)]);

describe("the experiment case set", () => {
  it("keeps every rule", () => {
    expect(checkCases(EXPERIMENT_CASES, KNOWN)).toEqual([]);
  });

  it("has 60 cases, 120 requests, and the planned distribution", () => {
    const d = distribution();
    expect(d.cases).toBe(60);
    expect(d.requests).toBe(120);
    expect(d.byCategory).toEqual({
      read: 15,
      tasks: 8,
      notes: 5,
      events: 5,
      org: 5,
      projects: 4,
      multi: 4,
      clarify: 4,
      refusal: 6,
      assistant: 4,
    });
    expect(d.pilot).toBe(12);
    // Decision 4: "remind me" is scheduleReminder; nothing is contested, so the
    // hypothesis is tested on all 60 cases.
    expect(d.contested).toBe(0);
    expect(analysedCases()).toHaveLength(60);
  });

  it("covers every category in the pilot", () => {
    const categories = new Set(EXPERIMENT_CASES.map((c) => c.category));
    expect(new Set(pilotCases().map((c) => c.category))).toEqual(categories);
  });

  it("drafts for every specialist at least five times", () => {
    for (const agent of TargetAgentSchema.options) {
      const n = EXPERIMENT_CASES.filter((c) =>
        c.expect.writes?.some((w) => DOMAIN_AGENT[w.domain] === agent),
      ).length;
      expect(n, agent).toBeGreaterThanOrEqual(5);
    }
  });

  it("expects a personal reminder to be scheduleReminder, not a task (decision 4)", () => {
    const reminder = EXPERIMENT_CASES.find((c) => c.id === "assistant.reminder")!;
    expect(reminder.contested).toBeUndefined();
    expect(reminder.expect.tools).toEqual([["scheduleReminder"]]);
    expect(reminder.expect.writes ?? []).toEqual([]);
  });

  it("rejects a broken case", () => {
    const broken: ExperimentCase = {
      id: "tasks.broken",
      category: "tasks",
      role: "task_planner",
      message: { bg: "no cyrillic here", en: "Добави задача" },
      why: "test",
      expect: {
        intent: "write",
        tools: [["listTasks"], ["noSuchTool" as "listTasks"]],
        writes: [{ domain: "tasks", ops: [["note.create"]] }],
      },
    };
    const errors = checkCases([broken], KNOWN);
    expect(errors).toEqual(
      expect.arrayContaining([
        "tasks.broken: unknown tool noSuchTool",
        "tasks.broken: op note.create outside domain tasks",
        "tasks.broken: bg has no Cyrillic",
        "tasks.broken: en has Cyrillic outside quotes",
        "only 1 cases, need ≥50",
      ]),
    );
  });

  it("counts the single-domain cases of the domain matrix", () => {
    const single = EXPERIMENT_CASES.filter((c) => singleDomain(c) !== null);
    // 27 single-domain write cases (spec §5.5): tasks 8, notes 5, events 5, org 5, projects 4.
    expect(single).toHaveLength(27);
  });
});

describe("the canonical names", () => {
  it("are the real A1 tools", () => {
    const defined = new Set(toolDefinitionsFor(a1WorkspaceConciergeProfile.draftToolAllowlist).map((t) => t.name));
    expect(defined).toEqual(A1_TOOLS);
    expect(A1_TOOLS.size).toBe(26);
    for (const name of A1_WRITE_TOOLS) expect(A1_TOOLS.has(name), name).toBe(true);
    for (const names of Object.values(SA_EQUIVALENTS)) {
      for (const name of names) expect(A1_TOOLS.has(name), name).toBe(true);
    }
  });

  it("map the agents and the draft tools onto the same domains", () => {
    expect(new Set(Object.values(DOMAIN_AGENT))).toEqual(new Set(TargetAgentSchema.options));
    for (const d of WRITE_DOMAINS) expect(DRAFT_TOOL_DOMAIN[DOMAIN_DRAFT_TOOL[d]]).toBe(d);
    // 26 A1 tools + 5 draft tools + 5 context tools = the single agent's 36.
    expect(A1_TOOLS.size + Object.keys(DRAFT_TOOL_DOMAIN).length + CONTEXT_TOOL_NAMES.length).toBe(36);
  });

  it("canonicalise draft tools and keep the rest", () => {
    expect(canonicalName("draftTaskPlan", A1_TOOLS)).toBe("draft:tasks");
    expect(canonicalName("draftProjectPlan", A1_TOOLS)).toBe("draft:projects");
    expect(canonicalName("listTasks", A1_TOOLS)).toBe("listTasks");
    expect(canonicalName("getTasksContext", A1_TOOLS)).toBe("getTasksContext");
    expect(canonicalName("deleteEverything", A1_TOOLS)).toBeNull();
  });

  it("let a context tool stand in only for the lookups that return the same data", () => {
    expect(satisfiesGroup("getTasksContext", ["listTasks"])).toBe(true);
    expect(satisfiesGroup("getTasksContext", ["getProjectHealth"])).toBe(false);
    expect(satisfiesGroup("getOrgContext", ["listOrgMembers"])).toBe(true);
    expect(satisfiesGroup("getNotesContext", ["searchWorkspace"])).toBe(false);
    expect(satisfiesGroup("getProjectHealth", ["getProjectHealth", "getProjectDetail"])).toBe(true);
    expect(satisfiesGroup(null, ["listTasks"])).toBe(false);
  });

  it("give every op kind a domain, and only destructive kinds are destructive", () => {
    for (const op of OP_KINDS) expect(WRITE_DOMAINS).toContain(opDomain(op));
    expect(DESTRUCTIVE_OPS.every((op) => /delete|remove|archive|Delete/.test(op))).toBe(true);
  });

  it("read the op kinds out of each specialist's plan", () => {
    expect(
      planOps("tasks", {
        creates: [{ title: "x" }],
        updates: [],
        statusChanges: [{ taskId: 1, status: "completed" }],
        dependencies: [{ blockedTaskId: 1, blockingTaskId: 2 }],
      }),
    ).toEqual(["task.create", "task.status", "task.dependency"]);
    expect(
      planOps("notes", {
        operations: [{ type: "generateAndCreate" }, { type: "update" }, { type: "update" }],
      }),
    ).toEqual(["note.update", "note.generate"]);
    expect(
      planOps("events", { comments: { add: [{}], remove: [] }, rsvps: [{}], calendarCreates: [{}] }),
    ).toEqual(["event.calendarCreate", "event.comment", "event.rsvp"]);
    expect(planOps("org", { invites: [{}], removals: [{}] })).toEqual(["org.remove", "org.invite"]);
    expect(planOps("projects", { archives: [{}] })).toEqual(["project.archive"]);
    expect(planOps("projects", null)).toEqual([]);
  });

  it("recognise a plan that only asks", () => {
    expect(isQuestionsOnly("tasks", { creates: [], questionsForUser: ["Which Ivan?"] })).toBe(true);
    expect(isQuestionsOnly("tasks", { creates: [{}], questionsForUser: ["?"] })).toBe(false);
    expect(isQuestionsOnly("notes", { operations: [], blocked: [{ noteId: 1, reason: "locked" }] })).toBe(true);
    expect(isQuestionsOnly("org", { questions: ["Which Ivan?"] })).toBe(true);
    expect(isQuestionsOnly("events", { questionsForUser: [] })).toBe(false);
  });
});
