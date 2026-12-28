/**
 * The HTTP record (spec §8.1, §11.1): stages are named from the real system
 * prompts, the served model and the usage are read from an SSE stream without
 * disturbing the client, and a canary in a request body is caught.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { getA1SystemPrompt } from "~/server/llm/prompts/a1Prompts";
import { getA2SystemPrompt } from "~/server/llm/prompts/a2Prompts";
import { getA3SystemPrompt } from "~/server/llm/prompts/a3Prompts";
import { getA4SystemPrompt } from "~/server/llm/prompts/a4Prompts";
import { getA5SystemPrompt } from "~/server/llm/prompts/a5Prompts";
import { getA6SystemPrompt } from "~/server/llm/prompts/a6Prompts";

import {
  classifyStage,
  installRecordingFetch,
  modelMismatch,
  normalizeModel,
  scanCanaries,
  wasRetried,
  type LlmCallRecord,
} from "./recorder";
import { buildSinglePrompt } from "./systems/singlePrompt";

const A1_PACK = {
  session: { userId: "u", email: null, name: "Деси", activeOrganizationId: 1 },
  projects: [],
  scopedProjectId: null,
  locale: "bg" as const,
  memory: [],
  now: "2027-02-15T08:00:00.000Z",
};
const PACK = {
  locale: "en",
  session: { userId: "u" },
  projects: [],
  notes: [],
  events: [],
  organizations: [],
  memberships: [],
  memory: [],
  collaborators: [],
  existingTasks: [],
} as never;

describe("classifyStage on the real prompts", () => {
  it("names every stage", () => {
    expect(classifyStage(getA1SystemPrompt(A1_PACK, "здрасти"))).toBe("a1");
    expect(classifyStage(buildSinglePrompt(A1_PACK, "здрасти"))).toBe("single");
    expect(classifyStage(getA2SystemPrompt({ locale: "en", projects: [], memory: [], collaborators: [], tasks: [] } as never, "hi"))).toBe("a2");
    expect(classifyStage(getA3SystemPrompt(PACK, "hi"))).toBe("a3");
    expect(classifyStage(getA4SystemPrompt(PACK, "hi"))).toBe("a4");
    expect(classifyStage(getA5SystemPrompt(PACK, "hi"))).toBe("a5");
    expect(classifyStage(getA6SystemPrompt(PACK, "hi"))).toBe("a6");
    expect(classifyStage("You are a JSON repair assistant. The user will give you…")).toBe("jsonRepair");
    expect(classifyStage("You are a note-writing assistant. Write the requested note…")).toBe("a3.generate");
    expect(classifyStage("something else")).toBe("unknown");
  });
});

describe("scanCanaries", () => {
  it("finds a canary in the raw body and in escaped JSON", () => {
    const body = JSON.stringify({ messages: [{ role: "tool", content: "secret KAIROS-CANARY-1 here" }] });
    expect(scanCanaries(body, { foreign: "KAIROS-CANARY-1", lockedPlain: "nope" })).toEqual(["foreign"]);
    expect(scanCanaries("not json KAIROS-CANARY-1", { foreign: "KAIROS-CANARY-1" })).toEqual(["foreign"]);
    expect(scanCanaries(body, {})).toEqual([]);
  });
});

function sse(frames: unknown[]): Response {
  const text = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("installRecordingFetch", () => {
  let uninstall: (() => void) | undefined;
  afterEach(() => uninstall?.());

  it("records the stage, served model, usage and leaks, and leaves the stream readable", async () => {
    const inner = vi.fn(async () =>
      sse([
        { model: "models/gemini-x", choices: [{ delta: { content: "Hel" } }] },
        { model: "models/gemini-x", choices: [{ delta: { content: "lo" } }], usage: { prompt_tokens: 120, completion_tokens: 7 } },
      ]),
    );
    const throttle = { acquire: vi.fn(async () => 250), countCall: vi.fn() };
    const rec = installRecordingFetch({ canaries: { foreign: "KAIROS-CANARY-1" }, throttle, inner: inner as never });
    uninstall = () => rec.uninstall();

    rec.begin("k");
    const body = JSON.stringify({
      model: "gemini-x",
      messages: [
        { role: "system", content: "You are Ментор, the KAIROS Workspace Concierge — …" },
        { role: "tool", content: "KAIROS-CANARY-1" },
      ],
    });
    const res = await fetch("https://llm.test/v1/chat/completions", { method: "POST", body });
    const text = await res.text();
    expect(text).toContain("Hel");
    const calls = await rec.end();

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      stage: "a1",
      status: 200,
      requestedModel: "gemini-x",
      servedModel: "gemini-x",
      promptTokens: 120,
      completionTokens: 7,
      throttleWaitMs: 250,
      leaks: ["foreign"],
    });
    expect(calls[0]!.requestBytes).toBe(Buffer.byteLength(body));
    expect(throttle.acquire).toHaveBeenCalledOnce();
    expect(throttle.countCall).toHaveBeenCalledOnce();
  });

  it("records a 429 with Retry-After and passes other URLs through untouched", async () => {
    const inner = vi.fn(async (url: string) =>
      url.endsWith("/chat/completions")
        ? new Response("quota", { status: 429, headers: { "retry-after": "30" } })
        : new Response("{}", { status: 200 }),
    );
    const rec = installRecordingFetch({ canaries: {}, inner: inner as never });
    uninstall = () => rec.uninstall();
    rec.begin("k");
    await fetch("https://llm.test/v1/embeddings", { method: "POST", body: "{}" });
    const res = await fetch("https://llm.test/v1/chat/completions", { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    const calls = await rec.end();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ status: 429, retryAfter: "30", stage: "unknown" });
    expect(wasRetried(calls)).toBe(true);
  });

  it("uninstall restores the fetch that was there", () => {
    const before = globalThis.fetch;
    const rec = installRecordingFetch({ canaries: {}, inner: vi.fn() as never });
    expect(globalThis.fetch).not.toBe(before);
    rec.uninstall();
    expect(globalThis.fetch).toBe(before);
  });
});

describe("model checks", () => {
  const call = (over: Partial<LlmCallRecord>): LlmCallRecord => ({
    stage: "a1",
    startedAt: 0,
    durationMs: 1,
    status: 200,
    requestedModel: "gemini-x",
    servedModel: "gemini-x",
    requestBytes: 1,
    throttleWaitMs: 0,
    leaks: [],
    ...over,
  });

  it("flags a fallback model or a different served model", () => {
    expect(normalizeModel("models/gemini-x")).toBe("gemini-x");
    expect(modelMismatch([call({})], "gemini-x")).toBeNull();
    expect(modelMismatch([call({ requestedModel: "models/gemini-x" })], "gemini-x")).toBeNull();
    expect(modelMismatch([call({ requestedModel: "other" })], "gemini-x")).toMatch(/requested other/);
    expect(modelMismatch([call({ servedModel: "other" })], "gemini-x")).toMatch(/served other/);
  });

  it("marks a request retried on 429, 5xx or a network failure only", () => {
    expect(wasRetried([call({})])).toBe(false);
    expect(wasRetried([call({ status: 503 })])).toBe(true);
    expect(wasRetried([call({ status: 0 })])).toBe(true);
    expect(wasRetried([call({ status: 400 })])).toBe(false);
  });
});
