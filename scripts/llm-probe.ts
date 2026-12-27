/**
 * LLM endpoint capability probe.
 *
 * The agent layer is being rebuilt around native tool calling, streaming and
 * schema-constrained JSON. Which of those a given OpenAI-compatible endpoint
 * actually implements varies wildly — "OpenAI-compatible" routinely means
 * `/chat/completions` and nothing else. Rather than assume, probe once and
 * build against the answer.
 *
 * Usage:
 *   pnpm llm:probe              the primary provider
 *   pnpm llm:probe -- --backup  the backup provider (LLM_BACKUP_PROVIDER)
 *
 * Resolves the endpoint exactly as the app does - the `LLM_PROVIDER` preset plus
 * any explicit overrides, through the shared resolver - so a green probe is a
 * statement about the configuration the agents will actually send, not about a
 * second reading of the same variables. Costs a handful of tiny completions.
 */

import { resolveLlmConfig } from "../src/server/llm/core/providers";

const RESOLVED = resolveLlmConfig(process.env);
const PROBE_BACKUP = process.argv.includes("--backup");
const CONFIG = PROBE_BACKUP ? RESOLVED.backup : RESOLVED;
const BASE_URL = CONFIG?.baseUrl ?? "";
const API_KEY = CONFIG?.apiKey ?? "";
const MODEL = CONFIG?.models[0] ?? "";

const PASS = "✓";
const FAIL = "✗";
const WARN = "!";

interface ProbeResult {
  name: string;
  ok: boolean;
  detail: string;
  /** Set when the capability is optional and absence only degrades quality. */
  soft?: boolean;
}

const results: ProbeResult[] = [];

function record(name: string, ok: boolean, detail: string, soft = false) {
  results.push({ name, ok, detail, soft });
  const mark = ok ? PASS : soft ? WARN : FAIL;
  console.log(`  ${mark} ${name}${detail ? ` — ${detail}` : ""}`);
}

/**
 * The chat-template flags the real client would send for this model.
 *
 * Mirrors `CHAT_TEMPLATE_KWARGS` in `src/server/llm/core/modelClient.ts`. A
 * probe that omits them is not probing what the app sends: hybrid-thinking
 * DeepSeek V4 on NVIDIA NIM hangs until the request times out when the flag is
 * absent, so every capability below reported a false negative.
 *
 * Matched on the model id with any vendor namespace stripped, and by prefix, so
 * a dated build ("...-0731") inherits its family's entry.
 */
const PROBE_TEMPLATE_KWARGS: ReadonlyArray<
  readonly [prefix: string, kwargs: Record<string, unknown>]
> = [
  ["deepseek-v4-flash", { thinking: true, reasoning_effort: "low" }],
  ["deepseek-v4-pro", { thinking: true, reasoning_effort: "low" }],
  ["nemotron-3", { enable_thinking: true }],
];

const THINKING_MIN_TOKENS = 768;

function templateKwargs(): Record<string, unknown> | undefined {
  const bare = MODEL.slice(MODEL.lastIndexOf("/") + 1);
  return PROBE_TEMPLATE_KWARGS.find(([prefix]) => bare.startsWith(prefix))?.[1];
}

/**
 * Models taking a top-level `reasoning_effort`, mirroring `REASONING_EFFORT_MODELS`
 * in `src/server/llm/core/modelClient.ts`.
 *
 * Probed at "low" because that is the cheapest rung the app ever asks for, and
 * because the alternative is the model's own default — `max` on Kimi K3 — which
 * would have every probe below spend its whole tiny budget thinking and report a
 * false negative. Same reasoning as the flags above: probe what the app sends.
 */
const PROBE_REASONING_EFFORT: ReadonlyArray<readonly [prefix: string, effort: string]> = [
  ["kimi-k3", "low"],
];

function reasoningEffort(): string | undefined {
  const bare = MODEL.slice(MODEL.lastIndexOf("/") + 1);
  return PROBE_REASONING_EFFORT.find(([prefix]) => bare.startsWith(prefix))?.[1];
}

async function post(
  body: Record<string, unknown>,
): Promise<{ status: number; json: unknown; text: string }> {
  const kwargs = templateKwargs();
  if (kwargs && !("chat_template_kwargs" in body)) {
    body = { ...body, chat_template_kwargs: kwargs };
  }
  const effort = reasoningEffort();
  if (effort && !("reasoning_effort" in body)) {
    body = { ...body, reasoning_effort: effort };
  }
  // Reasoning tokens are spent before the first visible character, so the tiny
  // budgets below (16-256) can be consumed entirely by thinking and come back
  // with empty content — which reads as a capability failure when it is only a
  // budget. Applied to every model, not just ones in the table above: a model
  // can reason without gating it behind a chat-template flag (Kimi K3 returns
  // `reasoning_content` and needs no flag at all).
  const asked = typeof body.max_tokens === "number" ? body.max_tokens : 0;
  if (asked < THINKING_MIN_TOKENS) {
    body = { ...body, max_tokens: THINKING_MIN_TOKENS };
  }
  // Free tiers rate-limit by the minute, and a probe fires a dozen calls back
  // to back. Without this every capability after the first few reports 429 and
  // the verdict claims the endpoint cannot do things it can.
  let res!: Response;
  for (let attempt = 0; ; attempt++) {
    res = await fetch(`${BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (res.status !== 429 || attempt >= 4) break;
    const wait = 5_000 * 2 ** attempt;
    console.log(`      (429 — waiting ${wait / 1000}s, retry ${attempt + 1}/4)`);
    await new Promise((r) => setTimeout(r, wait));
  }
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON error body */
  }
  return { status: res.status, json, text };
}

interface ProbeMessage {
  content?: unknown;
  reasoning_content?: unknown;
  tool_calls?: unknown;
}

/** Pull `choices[0].message` out of a completion response without trusting its shape. */
function firstMessage(json: unknown): ProbeMessage | null {
  const choices = (json as { choices?: unknown[] } | null)?.choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const msg = (choices[0] as { message?: unknown }).message;
  return msg && typeof msg === "object" ? (msg as ProbeMessage) : null;
}

/** The message text, or "" for any shape that isn't a string. */
function messageText(json: unknown): string {
  const content = firstMessage(json)?.content;
  return typeof content === "string" ? content : "";
}

function errorDetail(status: number, json: unknown, text: string): string {
  const msg = (json as { error?: { message?: string } } | null)?.error?.message;
  return `HTTP ${String(status)}: ${(msg ?? text).slice(0, 160)}`;
}

// ---------------------------------------------------------------------------
// Probes
// ---------------------------------------------------------------------------

async function probeModels() {
  try {
    const res = await fetch(`${BASE_URL}/models`, {
      headers: { Authorization: `Bearer ${API_KEY}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      record("GET /models", false, `HTTP ${String(res.status)}`, true);
      return;
    }
    const json = (await res.json()) as { data?: Array<{ id?: string }> };
    const ids = (json.data ?? []).map((m) => m.id).filter(Boolean) as string[];
    const listed = ids.includes(MODEL);
    record(
      "GET /models",
      true,
      `${String(ids.length)} models; "${MODEL}" ${listed ? "listed" : "NOT listed"}`,
      true,
    );
    // This check says nothing about the key. NVIDIA serves `/models` as a public
    // catalog — it returns 200 for a deliberately invalid key — so a ✓ here reads
    // as "credentials fine, endpoint fine" when it means only "the host is up".
    // A whole debugging session went into rate limits and model choice while the
    // real failure was a dead key, because this line looked like proof it wasn't.
    console.log(
      "      (note: this endpoint is public — a ✓ here does NOT validate the API key)",
    );
    if (!listed && ids.length > 0) {
      const near = ids.filter((id) => id.toLowerCase().includes("deepseek"));
      console.log(
        `      deepseek ids available: ${near.length ? near.join(", ") : "(none)"}`,
      );
    }
  } catch (err) {
    record(
      "GET /models",
      false,
      err instanceof Error ? err.message : String(err),
      true,
    );
  }
}

async function probeBasic() {
  const { status, json, text } = await post({
    model: MODEL,
    messages: [{ role: "user", content: "Reply with the single word: ready" }],
    max_tokens: 16,
  });
  if (status !== 200) {
    record("chat/completions", false, errorDetail(status, json, text));
    return;
  }
  const msg = firstMessage(json);
  const usage = (json as { usage?: Record<string, unknown> }).usage;
  const served = (json as { model?: string }).model;
  record(
    "chat/completions",
    true,
    `served by "${served ?? "?"}", reply: ${JSON.stringify(messageText(json).slice(0, 40))}`,
  );
  record(
    "usage accounting",
    !!usage,
    usage ? `fields: ${Object.keys(usage).join(", ")}` : "no usage object returned",
    true,
  );
  // Some providers put reasoning in a separate field; worth knowing before we
  // parse JSON out of `content`.
  if (msg && "reasoning_content" in msg) {
    record("reasoning_content", true, "present — must be ignored when parsing JSON", true);
  }
}

async function probeJsonObject() {
  const { status, json, text } = await post({
    model: MODEL,
    messages: [
      { role: "system", content: "Reply only with JSON." },
      { role: "user", content: 'Return {"ok": true} and nothing else.' },
    ],
    response_format: { type: "json_object" },
    max_tokens: 64,
  });
  if (status !== 200) {
    record("response_format: json_object", false, errorDetail(status, json, text));
    return;
  }
  const content = messageText(json);
  let parses = false;
  try {
    JSON.parse(content);
    parses = true;
  } catch {
    /* accepted the param but did not honour it */
  }
  record(
    "response_format: json_object",
    true,
    parses ? "accepted, output parses as JSON" : "accepted but output was NOT valid JSON",
  );
}

async function probeJsonSchema() {
  const { status, json, text } = await post({
    model: MODEL,
    messages: [{ role: "user", content: "Give me a task titled Write docs." }],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "task",
        strict: true,
        schema: {
          type: "object",
          properties: {
            title: { type: "string" },
            priority: { type: "string", enum: ["low", "medium", "high"] },
          },
          required: ["title", "priority"],
          additionalProperties: false,
        },
      },
    },
    max_tokens: 128,
  });
  if (status !== 200) {
    record(
      "response_format: json_schema",
      false,
      errorDetail(status, json, text),
      true,
    );
    return;
  }
  const content = messageText(json);
  let conforms = false;
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    conforms = typeof parsed.title === "string" && typeof parsed.priority === "string";
  } catch {
    /* ignore */
  }
  record(
    "response_format: json_schema",
    conforms,
    conforms ? "accepted and conformed" : `accepted but output did not conform: ${content.slice(0, 80)}`,
    true,
  );
}

async function probeTools() {
  const { status, json, text } = await post({
    model: MODEL,
    messages: [
      {
        role: "user",
        content: "How many tasks are in project 7? Use the tool.",
      },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "listTasks",
          description: "List the tasks belonging to a project.",
          parameters: {
            type: "object",
            properties: {
              projectId: { type: "number", description: "Project id" },
            },
            required: ["projectId"],
            additionalProperties: false,
          },
        },
      },
    ],
    tool_choice: "auto",
    max_tokens: 256,
  });

  if (status !== 200) {
    record("tools (function calling)", false, errorDetail(status, json, text));
    return;
  }

  const msg = firstMessage(json);
  const toolCalls = msg?.tool_calls;
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
    record(
      "tools (function calling)",
      false,
      `accepted the param but returned no tool_calls (content: ${messageText(json).slice(0, 80)})`,
    );
    return;
  }

  const call = toolCalls[0] as {
    id?: string;
    function?: { name?: string; arguments?: string };
    extra_content?: unknown;
  };
  let argsOk = false;
  try {
    const parsed = JSON.parse(call.function?.arguments ?? "") as { projectId?: unknown };
    argsOk = typeof parsed.projectId === "number";
  } catch {
    /* ignore */
  }
  record(
    "tools (function calling)",
    true,
    `called "${call.function?.name ?? "?"}", args ${argsOk ? "parsed correctly" : `unexpected: ${call.function?.arguments ?? ""}`}, id ${call.id ? "present" : "MISSING"}`,
  );

  // A tool loop is only possible if the endpoint accepts the tool result back.
  await probeToolRoundTrip(call);
}

/**
 * Feed a tool result back and confirm the endpoint completes the round trip.
 *
 * The call goes back with its `extra_content`, as the app sends it: Gemini 3 and
 * 4 put a `thought_signature` there and refuse this request with a 400 without
 * it, which is exactly the failure this step exists to catch.
 */
async function probeToolRoundTrip(call: {
  id?: string;
  function?: { name?: string; arguments?: string };
  extra_content?: unknown;
}) {
  if (call.extra_content !== undefined) {
    console.log("      (the call carries extra_content — sent back with the result)");
  }
  const { status, json, text } = await post({
    model: MODEL,
    messages: [
      { role: "user", content: "How many tasks are in project 7? Use the tool." },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: call.id ?? "call_1",
            type: "function",
            function: {
              name: call.function?.name ?? "listTasks",
              arguments: call.function?.arguments ?? '{"projectId":7}',
            },
            ...(call.extra_content !== undefined
              ? { extra_content: call.extra_content }
              : {}),
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: call.id ?? "call_1",
        content: JSON.stringify([{ id: 1, title: "Write docs" }, { id: 2, title: "Ship it" }]),
      },
    ],
    max_tokens: 128,
  });

  if (status !== 200) {
    record("tool result round-trip", false, errorDetail(status, json, text));
    return;
  }
  const content = messageText(json);
  record(
    "tool result round-trip",
    content.length > 0,
    content ? `answered: ${JSON.stringify(content.slice(0, 60))}` : "empty answer",
  );
}

async function probeStreaming() {
  try {
    const res = await fetch(`${BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: "user", content: "Count from 1 to 10, space separated." }],
        stream: true,
        max_tokens: 64,
      }),
      signal: AbortSignal.timeout(60_000),
    });

    if (!res.ok || !res.body) {
      record("stream: true", false, `HTTP ${String(res.status)}`);
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let frames = 0;
    let chars = 0;
    let sawDone = false;
    let buffer = "";

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === "[DONE]") {
          sawDone = true;
          continue;
        }
        frames++;
        try {
          const parsed = JSON.parse(payload) as {
            choices?: Array<{ delta?: { content?: string } }>;
          };
          chars += (parsed.choices?.[0]?.delta?.content ?? "").length;
        } catch {
          /* keep counting frames */
        }
      }
    }

    record(
      "stream: true",
      frames > 1,
      `${String(frames)} SSE frames, ${String(chars)} chars, [DONE] ${sawDone ? "sent" : "absent"}`,
    );
  } catch (err) {
    record("stream: true", false, err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  if (PROBE_BACKUP && !CONFIG) {
    console.error(
      "No backup provider resolved. Set LLM_BACKUP_PROVIDER (e.g. gemini) and\n" +
        "its LLM_API_KEY_<PROVIDER>, or LLM_BACKUP_BASE_URL / LLM_BACKUP_API_KEY /\n" +
        "LLM_BACKUP_MODEL directly.",
    );
    process.exit(1);
  }
  if (!BASE_URL || !API_KEY || !MODEL) {
    console.error(
      "No endpoint resolved. Set LLM_PROVIDER to a known preset (with its\n" +
        "LLM_API_KEY_<PROVIDER>), or set LLM_BASE_URL / LLM_API_KEY / LLM_MODEL\n" +
        "directly. Run it through dotenv:  pnpm llm:probe",
    );
    process.exit(1);
  }

  console.log(`\nProbing ${BASE_URL}`);
  console.log(
    `Provider: ${CONFIG?.provider ?? "(none - explicit env vars)"}${PROBE_BACKUP ? " [backup]" : ""}`,
  );
  console.log(`Model:    ${MODEL}\n`);

  await probeModels();
  await probeBasic();
  await probeJsonObject();
  await probeJsonSchema();
  await probeTools();
  await probeStreaming();

  const hardFailures = results.filter((r) => !r.ok && !r.soft);
  const toolsOk = results.find((r) => r.name === "tools (function calling)")?.ok ?? false;
  const roundTripOk = results.find((r) => r.name === "tool result round-trip")?.ok ?? false;

  console.log("\n─── Verdict ───");
  if (toolsOk && roundTripOk) {
    console.log(`${PASS} Native tool calling works. Build the tool loop on it.`);
  } else {
    console.log(
      `${FAIL} Native tool calling unavailable. Use the JSON tool-call protocol\n` +
        "  fallback, or point LLM_BASE_URL at a provider that supports tools.",
    );
  }
  console.log(
    hardFailures.length === 0
      ? `${PASS} No blocking failures.`
      : `${FAIL} ${String(hardFailures.length)} blocking failure(s): ${hardFailures.map((f) => f.name).join(", ")}`,
  );
  console.log("");
}

main().catch((err: unknown) => {
  console.error("Probe crashed:", err);
  process.exit(1);
});
