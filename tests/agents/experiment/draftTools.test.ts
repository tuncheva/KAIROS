/**
 * The single agent's draft tools (spec §2.2, §11.1): the hand-written JSON
 * Schemas the model reads agree with the specialists' Zod schemas that validate
 * the arguments, a valid plan of every domain is accepted and recorded, and the
 * module cannot write.
 */

import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import { DOMAIN_DRAFT_TOOL, WRITE_DOMAINS, type WriteDomain } from "./canonical";
import { createDraftSink, DRAFT_SCHEMAS, draftLoopTools, draftToolDefinition } from "./systems/draftTools";
import { SINGLE_RULES } from "./systems/singleRules";

type Json = { type?: unknown; properties?: Record<string, Json>; required?: string[]; items?: Json };

/** Peel the wrappers that do not change the shape. */
function unwrap(schema: z.ZodTypeAny): z.ZodTypeAny {
  let s = schema;
  for (;;) {
    if (s instanceof z.ZodOptional || s instanceof z.ZodNullable) s = s.unwrap() as z.ZodTypeAny;
    else if (s instanceof z.ZodDefault) s = s._def.innerType as z.ZodTypeAny;
    else if (s instanceof z.ZodCatch) s = s._def.innerType as z.ZodTypeAny;
    else if (s instanceof z.ZodEffects) s = s.innerType() as z.ZodTypeAny;
    else if (s instanceof z.ZodLazy) s = s.schema as z.ZodTypeAny;
    else if (s instanceof z.ZodPipeline) s = s._def.in as z.ZodTypeAny;
    else return s;
  }
}

/** A field the model may leave out: optional, defaulted or caught. */
function isOptional(schema: z.ZodTypeAny): boolean {
  let s = schema;
  for (;;) {
    if (s instanceof z.ZodOptional || s instanceof z.ZodDefault || s instanceof z.ZodCatch) return true;
    if (s instanceof z.ZodNullable) s = s.unwrap() as z.ZodTypeAny;
    else if (s instanceof z.ZodEffects) s = s.innerType() as z.ZodTypeAny;
    else return false;
  }
}

/** The object shapes a schema can take (one, or the options of a union). */
function shapes(schema: z.ZodTypeAny): Array<Record<string, z.ZodTypeAny>> {
  const s = unwrap(schema);
  if (s instanceof z.ZodObject) return [s.shape as Record<string, z.ZodTypeAny>];
  if (s instanceof z.ZodDiscriminatedUnion || s instanceof z.ZodUnion) {
    return (s.options as z.ZodTypeAny[]).flatMap(shapes);
  }
  return [];
}

/** Every mismatch between a JSON Schema and the Zod schema it describes, by path. */
function mismatches(json: Json, zod: z.ZodTypeAny, at: string): string[] {
  const out: string[] = [];
  const inner = unwrap(zod);
  if (json.items) {
    if (!(inner instanceof z.ZodArray)) return [`${at}: JSON array, Zod ${inner.constructor.name}`];
    return mismatches(json.items, inner.element as z.ZodTypeAny, `${at}[]`);
  }
  if (!json.properties) return out;
  const options = shapes(inner);
  if (options.length === 0) return [`${at}: JSON object, Zod ${inner.constructor.name}`];
  const union = options.length > 1;
  for (const [key, child] of Object.entries(json.properties)) {
    const owners = options.filter((shape) => key in shape);
    if (owners.length === 0) {
      out.push(`${at}.${key}: not in the Zod shape`);
      continue;
    }
    out.push(...mismatches(child, owners[0]![key]!, `${at}.${key}`));
  }
  const jsonRequired = new Set(json.required ?? []);
  if (!union) {
    const shape = options[0]!;
    for (const [key, field] of Object.entries(shape)) {
      const required = !isOptional(field);
      if (required && !jsonRequired.has(key)) out.push(`${at}.${key}: required in Zod, not in the JSON Schema`);
      if (!required && jsonRequired.has(key)) out.push(`${at}.${key}: required in the JSON Schema, optional in Zod`);
    }
  } else {
    for (const key of jsonRequired) {
      if (!options.every((shape) => key in shape && !isOptional(shape[key]!))) {
        out.push(`${at}.${key}: required in the JSON Schema, not in every Zod option`);
      }
    }
  }
  return out;
}

/** One small valid plan per domain, over made-up ids. */
const PLANS: Record<WriteDomain, Record<string, unknown>> = {
  tasks: {
    agentId: "task_planner",
    summary: "Прехвърлям резервацията на залата на Иван.",
    updates: [{ taskId: 17, patch: { assignedToId: "u-ivan" }, reason: "По молба на Деси." }],
  },
  notes: {
    agentId: "notes_vault",
    summary: "Нова бележка с телефона на домакина.",
    operations: [{ type: "create", content: "Домакин: 0888 000 000" }],
  },
  events: {
    agentId: "events_publisher",
    summary: "Записвам те за откриването.",
    rsvps: [{ eventId: 3, status: "going" }],
  },
  org: {
    summary: "Мария става администратор.",
    roleChanges: [
      { organizationId: 1, targetUserId: "u-maria", targetName: "Мария Иванова", newRole: "admin", rationale: "Поиска го Деси." },
    ],
  },
  projects: {
    summary: "Нов проект за летния лагер.",
    creates: [{ title: "Летен лагер 2027", organizationId: 1, rationale: "Поиска го Деси." }],
  },
};

describe("draft tools", () => {
  for (const domain of WRITE_DOMAINS) {
    const definition = draftToolDefinition(domain);

    it(`${DOMAIN_DRAFT_TOOL[domain]}: the JSON Schema agrees with the specialist's Zod schema`, () => {
      expect(mismatches(definition.parameters as Json, DRAFT_SCHEMAS[domain], domain)).toEqual([]);
    });

    it(`${DOMAIN_DRAFT_TOOL[domain]}: carries the specialist's hard rules`, () => {
      expect(SINGLE_RULES[domain].length).toBeGreaterThanOrEqual(3);
      for (const rule of SINGLE_RULES[domain]) expect(definition.description).toContain(rule.text);
    });

    it(`${DOMAIN_DRAFT_TOOL[domain]}: accepts a valid plan, records it and answers like a saved draft`, async () => {
      const sink = createDraftSink();
      const tool = draftLoopTools(sink)[DOMAIN_DRAFT_TOOL[domain]];
      const parsed = tool.inputSchema.safeParse(PLANS[domain]);
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
      const result = (await tool.execute({} as never, parsed.data as never)) as Record<string, unknown>;
      expect(result).toMatchObject({ draftId: `sa-${domain}-1`, accepted: true });
      expect(sink.plans).toHaveLength(1);
      expect(sink.plans[0]!.domain).toBe(domain);
    });
  }

  it("the checker itself catches a property the Zod shape does not have", () => {
    const json = { type: "object", properties: { nope: { type: "string" } }, required: [] };
    expect(mismatches(json, z.object({ yes: z.string().optional() }), "x")).toEqual(["x.nope: not in the Zod shape"]);
    expect(mismatches({ type: "object", properties: {}, required: [] }, z.object({ must: z.string() }), "x")).toEqual([
      "x.must: required in Zod, not in the JSON Schema",
    ]);
  });

  it("rejects a plan the specialist would reject", () => {
    const tool = draftLoopTools(createDraftSink()).draftNotesPlan;
    expect(tool.inputSchema.safeParse({ agentId: "notes_vault", summary: "x", operations: [{ type: "delete", noteId: 2 }] }).success).toBe(false);
  });

  it("never imports the database", () => {
    for (const file of ["systems/draftTools.ts", "systems/singleRules.ts", "canonical.ts"]) {
      const source = fs.readFileSync(path.join(__dirname, file), "utf8");
      expect(source, file).not.toMatch(/from\s+["']~\/server\/db/);
      expect(source, file).not.toMatch(/drizzle-orm/);
    }
  });
});
