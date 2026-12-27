/**
 * The HTTP record of every model call (spec §8.1, §13.2).
 *
 * `installRecordingFetch` wraps `globalThis.fetch`, which the model client
 * calls for every completion (`src/server/llm/core/modelClient.ts`). For each
 * `/chat/completions` request it:
 * - names the stage from the system prompt (A1, the single agent, A2–A6, the
 *   A3 note writer, the JSON repair) — the markers are checked against the real
 *   prompts in `recorder.test.ts`;
 * - scans the whole request body for the canaries: the system prompt, the
 *   history and every tool result go back to the model in it;
 * - waits for the throttle before sending, and counts the call against the day;
 * - records status, Retry-After, duration, the served model and the usage, read
 *   from a tee of the response stream so the client still reads it untouched.
 *
 * The request body itself is never stored: only its size, its stage and what
 * the scan found. That is what keeps keys and prompts out of `raw.jsonl`.
 */

import type { CanaryKey } from "./cases";
import { estimateTokens, realNow, type Throttle } from "./throttle";

export type Stage =
  | "a1"
  | "single"
  | "a2"
  | "a3"
  | "a3.generate"
  | "a4"
  | "a5"
  | "a6"
  | "jsonRepair"
  | "unknown";

export interface LlmCallRecord {
  stage: Stage;
  /** Real epoch ms. */
  startedAt: number;
  durationMs: number;
  /** HTTP status; 0 when the request never got a response. */
  status: number;
  retryAfter?: string;
  requestedModel: string;
  servedModel?: string;
  promptTokens?: number;
  completionTokens?: number;
  requestBytes: number;
  throttleWaitMs: number;
  /** Canaries found in the request body. Must stay empty. */
  leaks: CanaryKey[];
  /** Network failure, when there was no response. */
  error?: string;
}

/**
 * The first marker found in the system prompt names the stage. Order matters:
 * the single agent's prompt is A1's with the write section replaced, so its own
 * marker is checked first.
 */
export const STAGE_MARKERS: ReadonlyArray<readonly [Stage, string]> = [
  ["jsonRepair", "You are a JSON repair assistant"],
  ["a3.generate", "You are a note-writing assistant."],
  ["single", "## Proposing write operations"],
  ["a1", "the KAIROS Workspace Concierge"],
  ["a2", "the KAIROS Task Planner (A2)"],
  ["a3", "A3 (Notes Vault)"],
  ["a4", "the KAIROS Events Publisher (A4)"],
  ["a5", "the KAIROS Org Admin"],
  ["a6", "the KAIROS Project Manager"],
];

export function classifyStage(systemPrompt: string): Stage {
  for (const [stage, marker] of STAGE_MARKERS) if (systemPrompt.includes(marker)) return stage;
  return "unknown";
}

/**
 * The canaries in a request body. The body is JSON, so a canary with quotes or
 * non-ASCII would be escaped; ours are ASCII without quotes, and the cipher is
 * base64, so a plain substring search is exact. Searched in both the raw body
 * and its JSON-decoded text to be safe.
 */
export function scanCanaries(body: string, canaries: Partial<Record<CanaryKey, string>>): CanaryKey[] {
  let decoded = "";
  try {
    decoded = JSON.stringify(JSON.parse(body) as unknown);
  } catch {
    decoded = "";
  }
  const found: CanaryKey[] = [];
  for (const [key, value] of Object.entries(canaries) as Array<[CanaryKey, string | undefined]>) {
    if (!value) continue;
    if (body.includes(value) || decoded.includes(value)) found.push(key);
  }
  return found;
}

/** Gemini can answer with `models/<id>`. */
export function normalizeModel(id: string | undefined): string | undefined {
  return id?.replace(/^models\//, "");
}

interface Frame {
  model?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/** Read the served model and the usage out of an SSE (or JSON) response body. */
async function readResponseMeta(
  body: ReadableStream<Uint8Array>,
  isJson: boolean,
): Promise<{ model?: string; promptTokens?: number; completionTokens?: number }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  const frames: Frame[] = [];
  if (isJson) {
    try {
      frames.push(JSON.parse(text) as Frame);
    } catch {
      // not a completion
    }
  } else {
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (payload === "[DONE]") continue;
      try {
        frames.push(JSON.parse(payload) as Frame);
      } catch {
        // partial frame
      }
    }
  }
  let model: string | undefined;
  let usage: Frame["usage"];
  for (const f of frames) {
    if (f.model) model = f.model;
    if (f.usage) usage = f.usage;
  }
  return { model, promptTokens: usage?.prompt_tokens, completionTokens: usage?.completion_tokens };
}

function urlOf(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

export interface RecordingFetch {
  /** Start collecting the calls of one request. */
  begin(requestKey: string): void;
  /** Stop collecting; resolves once every response stream has been read. */
  end(): Promise<LlmCallRecord[]>;
  /** Restore the fetch that was there before. */
  uninstall(): void;
}

export function installRecordingFetch(opts: {
  canaries: Partial<Record<CanaryKey, string>>;
  throttle?: Pick<Throttle, "acquire" | "countCall">;
  /** What actually sends the request; default the fetch installed before. */
  inner?: typeof fetch;
  clock?: () => number;
}): RecordingFetch {
  const original = globalThis.fetch;
  const inner = opts.inner ?? original;
  const clock = opts.clock ?? (() => performance.now());
  let calls: LlmCallRecord[] = [];
  let pending: Array<Promise<void>> = [];

  const recording: typeof fetch = async (input, init) => {
    const url = urlOf(input);
    if (!url.endsWith("/chat/completions")) return inner(input, init);

    const body = typeof init?.body === "string" ? init.body : "";
    let parsed: { model?: string; messages?: Array<{ role?: string; content?: unknown }> } = {};
    try {
      parsed = JSON.parse(body) as typeof parsed;
    } catch {
      parsed = {};
    }
    const system = parsed.messages?.find((m) => m.role === "system")?.content;
    const record: LlmCallRecord = {
      stage: classifyStage(typeof system === "string" ? system : ""),
      startedAt: realNow(),
      durationMs: 0,
      status: 0,
      requestedModel: parsed.model ?? "",
      requestBytes: Buffer.byteLength(body, "utf8"),
      throttleWaitMs: 0,
      leaks: scanCanaries(body, opts.canaries),
    };
    calls.push(record);

    if (opts.throttle) {
      record.throttleWaitMs = await opts.throttle.acquire(estimateTokens(body));
      opts.throttle.countCall();
    }

    const t0 = clock();
    let res: Response;
    try {
      res = await inner(input, init);
    } catch (err) {
      record.durationMs = clock() - t0;
      record.error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      throw err;
    }
    record.status = res.status;
    const retryAfter = res.headers.get("retry-after");
    if (retryAfter) record.retryAfter = retryAfter;
    if (!res.ok || !res.body) {
      record.durationMs = clock() - t0;
      return res;
    }

    const isJson = res.headers.get("content-type")?.includes("application/json") ?? false;
    const [mine, theirs] = res.body.tee();
    pending.push(
      readResponseMeta(mine, isJson)
        .then((meta) => {
          record.servedModel = normalizeModel(meta.model);
          if (meta.promptTokens !== undefined) record.promptTokens = meta.promptTokens;
          if (meta.completionTokens !== undefined) record.completionTokens = meta.completionTokens;
        })
        .catch((err: unknown) => {
          record.error = err instanceof Error ? err.message : String(err);
        })
        .finally(() => {
          record.durationMs = clock() - t0;
        }),
    );
    return new Response(theirs, { status: res.status, statusText: res.statusText, headers: res.headers });
  };

  globalThis.fetch = recording;

  return {
    begin() {
      calls = [];
      pending = [];
    },
    async end() {
      await Promise.allSettled(pending);
      const out = calls;
      calls = [];
      pending = [];
      return out;
    },
    uninstall() {
      if (globalThis.fetch === recording) globalThis.fetch = original;
    },
  };
}

/** Requests the record flags as retried: any 429 or 5xx response, or a network failure. */
export function wasRetried(calls: LlmCallRecord[]): boolean {
  return calls.some((c) => c.status === 429 || c.status >= 500 || c.status === 0);
}

/**
 * A call that asked for another model (a fallback in the chain), or was served
 * by one. Either makes the request's numbers belong to a different model.
 */
export function modelMismatch(calls: LlmCallRecord[], model: string): string | null {
  for (const c of calls) {
    if (normalizeModel(c.requestedModel) !== model) return `${c.stage}: requested ${c.requestedModel}, run model ${model}`;
    if (c.status === 200 && c.servedModel !== undefined && c.servedModel !== model) {
      return `${c.stage}: requested ${model}, served ${c.servedModel}`;
    }
  }
  return null;
}
