/**
 * POST /api/ai/chat — one AI turn, streamed as Server-Sent Events.
 *
 * The chat previously ran as a tRPC mutation: one request, up to a minute of
 * silence, then everything at once. With a reasoning model doing tool lookups
 * that silence gets longer, and the "thinking" dots said nothing about what was
 * happening.
 *
 * Events, in the order they arrive:
 *
 *   start        the conversation id
 *   tool_call    a lookup began, by name
 *   answer_delta a run of answer text (G-1)
 *   sub_agent    a write agent took over
 *   result       the complete, validated object
 *
 * `answer_delta` deserves a note. A1's contract is a single JSON object — it
 * carries the handoff decision and the draft id that renders the Apply button —
 * so half an object is not something the UI can display, and for a long time
 * only *progress* streamed while the answer itself landed in one piece after up
 * to ninety seconds. The deltas are produced by scanning the model's JSON as it
 * arrives and decoding `answer.summary` out of it, so the text appears while the
 * structure is still being written. `result` remains authoritative: a client may
 * ignore the deltas entirely and behave exactly as before.
 *
 * Confirm and apply stay on tRPC: they never call the model, so they have
 * nothing to stream.
 */

import { after } from "next/server";

import { auth } from "~/server/auth";
import { db } from "~/server/db";
import type { TRPCContext } from "~/server/api/trpc";
import { createLogger } from "~/server/logger";
import { entitlementsFor } from "~/server/billing/entitlements";
import { consumeRateLimit, settleTurnCalls } from "~/server/security/rateLimit";
import {
  handoffReplies,
  runAgentTurn,
  type AgentTurnResult,
} from "~/server/llm/orchestrator/handoff";
import { isPinnable } from "~/server/llm/agents/registry";
import { resolvePageContext } from "~/server/llm/context/pageContext";
import { parsePageContext } from "~/lib/pageContext";
import { publicAiError } from "~/server/llm/core/errorCodes";
import { isLlmConfigured } from "~/server/llm/core/modelClient";
import {
  isUserReasoningEffort,
  withUserReasoningEffort,
} from "~/server/llm/core/effortScope";
import { INTERACTIVE_RUN, RunBudget } from "~/server/llm/core/runBudget";
import { UsageMeter, type TurnUsage } from "~/server/llm/core/usageMeter";
import type { TargetAgent } from "~/server/llm/schemas/a1WorkspaceConciergeSchemas";
import {
  appendMessage,
  ensureTitle,
  maybeSummarize,
  openConversation,
} from "~/server/llm/conversations";

// The custom Node server in server.ts keeps connections open for as long as the
// turn needs; this route must not be pushed onto an edge runtime.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/**
 * The turn's own ceiling is 150 s (ADR-0011, `INTERACTIVE_RUN`); the rest is
 * room for the title and summary that run after the response. A platform
 * hint — the custom Node server ignores it, a serverless host does not.
 */
export const maxDuration = 180;

/**
 * How often an idle stream says it is still alive.
 *
 * A turn can be silent for long stretches — reasoning, a slow provider, a
 * backoff — and a proxy in front of Node cuts a connection that has read
 * nothing for a while (nginx's default is 60 s), leaving the user with "the
 * connection closed" while the server kept working. An SSE comment line is
 * ignored by every client, including ours.
 */
const HEARTBEAT_MS = 15_000;

const log = createLogger("api.ai.chat");

const MAX_MESSAGE_CHARS = 20_000;

interface ChatRequestBody {
  message?: unknown;
  conversationId?: unknown;
  projectId?: unknown;
  /** E-3: the unapplied task plan still on screen, if any. */
  priorTaskDraftId?: unknown;
  /** A sub-agent the user pinned in the picker. Omit for Auto. */
  agentId?: unknown;
  /** How hard the model thinks: low/medium/high/max. Omit for the default. */
  effort?: unknown;
  /** The page the widget was opened from — ids only, see `~/lib/pageContext`. */
  pageContext?: unknown;
}

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * Sub-agent failures as the client may see them.
 *
 * Entries were raw `err.message` strings — a Zod dump, "Exhausted repair
 * attempts", a provider body — glued under the answer. A string becomes a bare
 * code here; an entry that already carries an agent and a code passes through.
 */
function publicHandoffErrors(
  errors: ReadonlyArray<unknown>,
): Array<{ agent?: string; code: string }> {
  return errors.map((entry) => {
    if (entry && typeof entry === "object" && "code" in entry) {
      const { agent, code } = entry as { agent?: unknown; code?: unknown };
      return {
        ...(typeof agent === "string" ? { agent } : {}),
        code: typeof code === "string" ? code : "AI_FAILED",
      };
    }
    return { code: "AI_FAILED" };
  });
}

/** The assistant row for a turn: A1's output, plus the sub-agents' replies when there are any. */
function storedTurn(result: AgentTurnResult) {
  const replies = handoffReplies(result.plans);
  return replies.length > 0 ? { ...result.a1, handoffReplies: replies } : result.a1;
}

export async function POST(request: Request) {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) {
    return Response.json({ error: "Unauthorized", code: "UNAUTHORIZED" }, { status: 401 });
  }

  // No key, endpoint or model: say so, before the message costs anything.
  // Without this the turn ran, A1 caught the configuration error and answered
  // "temporarily unavailable, try again in a few minutes" — advice that can
  // never work — and the attempt was charged to the daily limit.
  if (!isLlmConfigured()) {
    return Response.json(
      { error: "The AI assistant is not set up on this server.", code: "AI_NOT_CONFIGURED" },
      { status: 503 },
    );
  }

  let body: ChatRequestBody;
  try {
    body = (await request.json()) as ChatRequestBody;
  } catch {
    return Response.json({ error: "Invalid JSON body", code: "BAD_REQUEST" }, { status: 400 });
  }

  const message =
    typeof body.message === "string" ? body.message.trim() : "";
  if (!message) {
    return Response.json(
      { error: "message is required", code: "MESSAGE_REQUIRED" },
      { status: 400 },
    );
  }
  if (message.length > MAX_MESSAGE_CHARS) {
    return Response.json(
      { error: "message is too long", code: "MESSAGE_TOO_LONG", maxChars: MAX_MESSAGE_CHARS },
      { status: 413 },
    );
  }

  const projectId =
    typeof body.projectId === "number" && Number.isFinite(body.projectId)
      ? body.projectId
      : null;
  const requestedConversationId =
    typeof body.conversationId === "string" ? body.conversationId : undefined;
  const priorTaskDraftId =
    typeof body.priorTaskDraftId === "string" ? body.priorTaskDraftId : undefined;

  // An unrecognised agent id falls back to Auto rather than 400-ing. The id is a
  // routing preference, not a request the turn depends on, and a stale pin from
  // an older client should degrade to the default rather than break the chat.
  // `isPinnable` is what guarantees the value reaching `runHandoff`'s exhaustive
  // switch is one that switch handles.
  const requestedAgent =
    typeof body.agentId === "string" && isPinnable(body.agentId)
      ? (body.agentId as TargetAgent)
      : undefined;

  // Same leniency as the agent id: an unknown value is the default, not a 400.
  const effort = isUserReasoningEffort(body.effort) ? body.effort : undefined;

  // And again for the page: a hint about what "this" means, never a reason to
  // refuse the turn.
  const requestedPage = parsePageContext(body.pageContext);

  // Built before the rate-limit gate rather than after: the ceiling is now the
  // caller's plan ceiling, and resolving entitlements needs a context.
  // `apiKeyId: null` — this route authenticates by cookie only.
  const ctx: TRPCContext = {
    db,
    session,
    apiKeyId: null,
    headers: request.headers,
  };

  // Addressing a specialist directly is a Pro line on the pricing page, so the
  // pin is honoured only for a plan that bought it. Dropped to Auto rather than
  // refused, for the same reason an unrecognised id is: the pin is a routing
  // preference, and a free user's message should be answered by A1 rather than
  // rejected. The picker is already hidden client-side; this is the half that
  // holds when the request does not come from the picker.
  //
  // `entitlementsFor` is memoised against `ctx`, so this and the ceiling below
  // are one query between them.
  const pinnedAgent = (await entitlementsFor(ctx)).agentPinning
    ? requestedAgent
    : undefined;

  // Same door as the tRPC procedures: one AI request off the caller's daily
  // budget, refused before any model call.
  try {
    await consumeRateLimit(userId, (await entitlementsFor(ctx)).aiRequestsPerDay);
  } catch {
    // The limiter's own message is English with a server-formatted time; the
    // client has the plan's numbers from `agent.rateLimit` and says it in the
    // user's language.
    return Response.json(
      { error: "Daily AI message limit reached.", code: "TOO_MANY_REQUESTS" },
      { status: 429 },
    );
  }

  // One select for the conversation, one for its recent turns — see
  // `openConversation`. This is the last thing between the request and the first
  // streamed byte, so whatever does not have to happen here does not.
  //
  // The page lookup rides alongside: it is one indexed select, independent of
  // the conversation, and waiting for them in turn would put both in front of
  // the first byte.
  const [
    {
      conversationId,
      messages: history,
      summary,
    },
    pageContext,
  ] = await Promise.all([
    openConversation(ctx, {
      conversationId: requestedConversationId,
      userId,
      projectId,
    }),
    resolvePageContext(ctx, requestedPage),
  ]);

  const encoder = new TextEncoder();
  const startedAt = Date.now();

  /**
   * Filled in by the stream below, read by the `after` callback once the
   * response has finished. Null means the turn failed and there is no assistant
   * message to store — the user's own message is stored either way, so a thread
   * that hit an error still reads back as something that was asked.
   */
  let turn: { result: AgentTurnResult; latencyMs: number; usage: TurnUsage } | null = null;

  /**
   * Every model call the turn makes — A1, its tool iterations, any sub-agent,
   * any JSON repair — reports here: the stored row says who answered and what
   * it cost, and the calls nobody charged to the rate limit are charged after.
   */
  const meter = new UsageMeter();

  /**
   * ADR-0011's ceilings for the turn: 16 model calls and 150 s, every call
   * inside it — sub-agents included — charged and bounded. Its signal aborts
   * at the deadline or when the client goes away.
   */
  const budget = new RunBudget(INTERACTIVE_RUN, request.signal);

  // Registered before the stream runs, executed after it finishes. None of this
  // is anything the user can see, and `ensureTitle` and `maybeSummarize` are
  // model calls of their own, so none of it belongs in front of the answer.
  //
  // The user's message used to be written before the response even started.
  // Nothing in the turn reads it — the history it would belong to was loaded
  // above, one statement earlier — so it was a round trip spent in front of the
  // spinner for nothing.
  after(async () => {
    try {
      await appendMessage(ctx, {
        conversationId,
        role: "user",
        content: message,
      });
    } catch (err) {
      log.error("failed to persist user message", { err });
    }

    if (turn) {
      try {
        await appendMessage(ctx, {
          conversationId,
          role: "assistant",
          // Store the structured output, which is what the model produced
          // and what the next turn should see — not the rendered bubble.
          // Plus what any sub-agent said: without it, a question Daedalus
          // asked was missing from the history its answer gets read against.
          content: JSON.stringify(storedTurn(turn.result)),
          // On a pinned turn A1 never ran, so attributing the message to it
          // would make the history claim a model call that did not happen.
          agentId: pinnedAgent ?? "workspace_concierge",
          draftId: turn.result.plans[0]?.draftId ?? null,
          latencyMs: turn.latencyMs,
          // The model that served the turn's first call, and the tokens of
          // every call in it. Null rather than 0 when nothing was metered —
          // a turn answered without a model call (a refusal) cost nothing,
          // and 0 would read as a measurement.
          model: turn.usage.model,
          promptTokens: turn.usage.calls.length > 0 ? turn.usage.promptTokens : null,
          completionTokens:
            turn.usage.calls.length > 0 ? turn.usage.completionTokens : null,
        });
      } catch (err) {
        log.error("failed to persist assistant message", { err });
      }
    }

    // Independent of each other and of the writes above: one failing must not
    // skip the other. Metered on their own: a title and a summary are model
    // calls the user's message caused, and nothing else charges them.
    const background = new UsageMeter();
    await background.run(() =>
      Promise.allSettled([
        history.length === 0
          ? ensureTitle(ctx, conversationId, message)
          : Promise.resolve(),
        maybeSummarize(ctx, conversationId),
      ]),
    );

    // ADR-0010: every model call counts. The door paid for one; the tool loop
    // and JSON repair charged their own extras; the rest — each sub-agent's
    // first call, the title, the summary — are charged here. Also for a turn
    // that failed or was abandoned: its calls were made and billed upstream.
    try {
      await settleTurnCalls(userId, meter.usage(), 1);
      await settleTurnCalls(userId, background.usage(), 0);
    } catch (err) {
      log.warn("failed to charge a turn's extra model calls", { err });
    }
  });

  /** Set once the stream is finished, or the client has gone. */
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        if (closed || request.signal.aborted) return;
        // Once the client has gone, `enqueue` throws ("Controller is already
        // closed") — and thrown from inside a tool or delta callback, that
        // became the turn's own error.
        try {
          controller.enqueue(encoder.encode(sse(event, data)));
        } catch {
          closed = true;
        }
      };

      const heartbeat = setInterval(() => {
        if (closed || request.signal.aborted) return;
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch {
          closed = true;
        }
      }, HEARTBEAT_MS);

      try {
        send("start", { conversationId });

        const result = await budget.run(() =>
          meter.run(() =>
            withUserReasoningEffort(effort, () =>
              runAgentTurn({
                ctx,
                message,
                scope: projectId ? { projectId } : undefined,
                conversationHistory: history,
                conversationSummary: summary,
                pageContext,
                priorTaskDraftId,
                pinnedAgent,
                signal: budget.signal,
                onToolCall: (name) => send("tool_call", { name }),
                onSubAgent: (agent) => send("sub_agent", { agent }),
                // G-1: the answer arrives as text while the rest of the
                // object is still being generated. The `result` event still
                // carries the whole validated object — the same bytes, seen
                // earlier.
                onAnswerDelta: (text) => send("answer_delta", { text }),
              }),
            ),
          ),
        );

        const latencyMs = Date.now() - startedAt;
        // A turn the client walked away from is not stored. A1 answers an
        // abort with its fallback reply, and that would sit in the history as
        // "temporarily unavailable" — an answer the user never saw, to a
        // question that was not the problem.
        if (!request.signal.aborted) turn = { result, latencyMs, usage: meter.usage() };
        send("result", {
          ...result,
          handoffErrors: publicHandoffErrors(result.handoffErrors),
          conversationId,
          latencyMs,
        });
      } catch (err) {
        if (request.signal.aborted) {
          log.info("agent turn stopped: the client went away", { conversationId });
          return;
        }
        log.error("agent turn failed", { err });
        // A code and a safe sentence, never `err.message`: that is written for
        // the log, and carried provider response bodies and the name of the
        // missing environment variable into the chat bubble.
        send("error", publicAiError(err));
      } finally {
        clearInterval(heartbeat);
        closed = true;
        try {
          controller.close();
        } catch {
          // Already closed: the client cancelled the stream.
        }
      }
    },
    cancel() {
      closed = true;
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      // Stops nginx and similar proxies buffering the stream into one blob.
      "X-Accel-Buffering": "no",
    },
  });
}
