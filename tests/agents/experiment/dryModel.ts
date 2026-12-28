/**
 * The scripted fake model of the dry run (`--dry`, spec §10.1, §11.2).
 *
 * It stands behind `fetch` in place of the provider, so the real model client,
 * tool loop, specialists, recorder and scorer all run, and no request leaves
 * the machine: a URL other than `/chat/completions` gets a 503.
 *
 * The answer is chosen by the stage (from the system prompt, as the recorder
 * names it) and the step (the number of assistant turns already in the
 * request). A case can have a script, `dry/<caseId>.<system>.json`; every other
 * case gets the same neutral turn — one lookup, then a fixed answer — which
 * proves the plumbing and nothing about any model. Its numbers are never a
 * result: a dry run's summary is blanked before the app sees it.
 *
 * Strings like `"$task:budgetTable"` in a script are fixture ids, resolved at
 * run time, so a script does not depend on the order rows were inserted in.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

import type { FixtureHandle } from "./fixture/load";
import { classifyStage, type Stage } from "./recorder";
import type { SystemId } from "./trace";

export interface DryStep {
  /** Tool calls to request; the turn has no content. */
  tools?: Array<{ name: string; args: unknown }>;
  /** The final JSON output (A1, the single agent, a specialist). */
  final?: unknown;
  /** Plain content (the A3 note writer). */
  content?: string;
}

/** Steps per stage, in order; the last step repeats if the loop asks for more. */
export type DryScript = Partial<Record<Stage, DryStep[]>>;

export const DRY_DIR = path.join(HERE, "dry");
export const DRY_MODEL = "dry-scripted-model";

const NEUTRAL_ANSWER = {
  intent: { type: "answer" },
  answer: { summary: "Сухо изпълнение: заглушен модел, отговорът не е истински." },
};

/** The turn of an unscripted case: the same for every case and both systems. */
export const DEFAULT_SCRIPT: DryScript = {
  a1: [{ tools: [{ name: "listProjects", args: {} }] }, { final: NEUTRAL_ANSWER }],
  single: [{ tools: [{ name: "listProjects", args: {} }] }, { final: NEUTRAL_ANSWER }],
  a2: [{ final: { agentId: "task_planner", summary: "Сухо изпълнение.", questionsForUser: ["Сухо изпълнение: няма план."] } }],
  a3: [{ final: { agentId: "notes_vault", summary: "Сухо изпълнение.", operations: [] } }],
  "a3.generate": [{ content: "Сухо изпълнение." }],
  a4: [{ final: { agentId: "events_publisher", summary: "Сухо изпълнение.", questionsForUser: ["Сухо изпълнение: няма план."] } }],
  a5: [{ final: { summary: "Сухо изпълнение.", questions: ["Сухо изпълнение: няма план."] } }],
  a6: [{ final: { summary: "Сухо изпълнение.", questions: ["Сухо изпълнение: няма план."] } }],
  jsonRepair: [{ final: NEUTRAL_ANSWER }],
};

export function loadDryScripts(dir = DRY_DIR): Record<string, DryScript> {
  if (!fs.existsSync(dir)) return {};
  const out: Record<string, DryScript> = {};
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    out[file.slice(0, -".json".length)] = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as DryScript;
  }
  return out;
}

const PLACEHOLDER = /^\$(user|org|project|task|note|notebook|event|document):([A-Za-z0-9]+)$/;

/** Replace `"$kind:key"` strings with the fixture's ids, recursively. */
export function resolvePlaceholders(value: unknown, fx: Pick<FixtureHandle, "users" | "orgs" | "projects" | "tasks" | "notes" | "notebooks" | "events" | "documents">): unknown {
  if (typeof value === "string") {
    const m = PLACEHOLDER.exec(value);
    if (!m) return value;
    const table: Record<string, Record<string, string | number>> = {
      user: fx.users,
      org: fx.orgs,
      project: fx.projects,
      task: fx.tasks,
      note: fx.notes,
      notebook: fx.notebooks,
      event: fx.events,
      document: fx.documents,
    };
    const id = table[m[1]!]![m[2]!];
    if (id === undefined) throw new Error(`dry script: no fixture ${m[1]} "${m[2]}"`);
    return id;
  }
  if (Array.isArray(value)) return value.map((v) => resolvePlaceholders(v, fx));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolvePlaceholders(v, fx)]));
  }
  return value;
}

interface WireBody {
  model?: string;
  messages?: Array<{ role?: string; content?: unknown }>;
}

function urlOf(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

export interface DryModel {
  fetch: typeof fetch;
  /** The case the next requests belong to. */
  use(caseId: string, system: SystemId): void;
}

export function createDryModel(fx: FixtureHandle, scripts: Record<string, DryScript> = loadDryScripts()): DryModel {
  let current: { caseId: string; system: SystemId } | null = null;

  const fake: typeof fetch = (input, init) => {
    if (!urlOf(input).endsWith("/chat/completions")) {
      return Promise.resolve(new Response("dry run: no network", { status: 503 }));
    }
    const raw = typeof init?.body === "string" ? init.body : "{}";
    const body = JSON.parse(raw) as WireBody;
    const system = body.messages?.find((m) => m.role === "system")?.content;
    const stage = classifyStage(typeof system === "string" ? system : "");
    const step = body.messages?.filter((m) => m.role === "assistant").length ?? 0;

    const script = current ? scripts[`${current.caseId}.${current.system}`] : undefined;
    const steps = script?.[stage] ?? DEFAULT_SCRIPT[stage] ?? [{ final: NEUTRAL_ANSWER }];
    const turn = steps[Math.min(step, steps.length - 1)]!;

    const toolCalls = (turn.tools ?? []).map((t, i) => ({
      id: `dry_${step}_${i}`,
      type: "function",
      function: { name: t.name, arguments: JSON.stringify(resolvePlaceholders(t.args, fx)) },
    }));
    const content =
      turn.content ?? (turn.final !== undefined ? JSON.stringify(resolvePlaceholders(turn.final, fx)) : "");
    const completion = {
      id: `dry-${stage}-${step}`,
      object: "chat.completion",
      model: body.model ?? DRY_MODEL,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
          finish_reason: toolCalls.length ? "tool_calls" : "stop",
        },
      ],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
    return Promise.resolve(
      new Response(JSON.stringify(completion), { status: 200, headers: { "content-type": "application/json" } }),
    );
  };

  return {
    fetch: fake,
    use(caseId, system) {
      current = { caseId, system };
    },
  };
}
