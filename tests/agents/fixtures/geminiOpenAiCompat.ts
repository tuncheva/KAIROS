/**
 * Gemini's OpenAI-compatible endpoint (`/v1beta/openai/chat/completions`), as
 * fixtures.
 *
 * Reconstructed, not captured: there was no key in the environment these were
 * written in, so the shapes come from Google's OpenAI-compatibility and
 * thought-signature guides as quoted in the 2026-12-26 provider review, and from
 * the experiments run against `modelClient.ts` in that review. What they pin
 * down:
 *
 * - a streamed tool call arrives whole, in one frame, **without** `index`;
 * - parallel calls arrive in separate frames, still without `index`;
 * - only the first call of a step carries
 *   `extra_content.google.thought_signature`;
 * - a request whose step comes back with that first signature missing is
 *   refused with a 400, `INVALID_ARGUMENT`, in a body that is a JSON *array*.
 *
 * `pnpm llm:probe` with a real key is what confirms them.
 */

export const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
export const GEMINI_MODEL = "gemini-3.5-flash-lite";

export interface GeminiCall {
  id: string;
  name: string;
  args: unknown;
  /** Present on the first call of a step only, as Gemini sends it. */
  signature?: string;
}

/** One `chat.completion.chunk` frame. */
export function geminiFrame(
  delta: Record<string, unknown>,
  opts: { finishReason?: string | null; usage?: Record<string, number> } = {},
): string {
  return `data: ${JSON.stringify({
    id: "gemini-chunk",
    object: "chat.completion.chunk",
    created: 1_766_700_000,
    model: GEMINI_MODEL,
    choices: [
      { index: 0, delta, finish_reason: opts.finishReason ?? null },
    ],
    ...(opts.usage ? { usage: opts.usage } : {}),
  })}\n\n`;
}

/** The wire shape of one tool call in a Gemini delta: no `index`. */
export function geminiWireCall(call: GeminiCall): Record<string, unknown> {
  return {
    id: call.id,
    type: "function",
    function: { name: call.name, arguments: JSON.stringify(call.args) },
    ...(call.signature
      ? { extra_content: { google: { thought_signature: call.signature } } }
      : {}),
  };
}

const USAGE = { prompt_tokens: 120, completion_tokens: 18, total_tokens: 138 };

/** A step that calls tools: one frame per call, then the finish frame. */
export function geminiToolCallFrames(calls: GeminiCall[]): string[] {
  return [
    ...calls.map((call, i) =>
      geminiFrame({
        ...(i === 0 ? { role: "assistant" } : {}),
        tool_calls: [geminiWireCall(call)],
      }),
    ),
    geminiFrame({}, { finishReason: "tool_calls", usage: USAGE }),
    "data: [DONE]\n\n",
  ];
}

/** A step that answers in text. */
export function geminiTextFrames(text: string): string[] {
  return [
    geminiFrame({ role: "assistant", content: text }),
    geminiFrame({}, { finishReason: "stop", usage: USAGE }),
    "data: [DONE]\n\n",
  ];
}

export function sseResponse(frames: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

/** The 400 Gemini answers a missing signature with. The body is an array. */
export function geminiMissingSignature(callName: string): Response {
  return new Response(
    JSON.stringify([
      {
        error: {
          code: 400,
          message: `Function call is missing a thought_signature in functionCall parts. This is required for tools to work correctly, and missing thought_signature may lead to degraded model performance. Additional data, function call \`default_api:${callName}\` , position 2. Please refer to https://ai.google.dev/gemini-api/docs/thought-signatures for more details.`,
          status: "INVALID_ARGUMENT",
        },
      },
    ]),
    { status: 400, headers: { "Content-Type": "application/json" } },
  );
}

interface WireAssistantStep {
  role?: string;
  tool_calls?: Array<{
    function?: { name?: string };
    extra_content?: { google?: { thought_signature?: unknown } };
  }>;
}

/**
 * The check Gemini 3 runs on a request: the first call of every step in the
 * turn must carry a signature. Returns the 400 it would send, or null.
 */
export function geminiSignatureViolation(body: {
  messages?: WireAssistantStep[];
}): Response | null {
  for (const message of body.messages ?? []) {
    if (message.role !== "assistant" || !message.tool_calls?.length) continue;
    const first = message.tool_calls[0]!;
    if (typeof first.extra_content?.google?.thought_signature !== "string") {
      return geminiMissingSignature(first.function?.name ?? "unknown");
    }
  }
  return null;
}
