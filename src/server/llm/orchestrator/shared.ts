/**
 * Shared plumbing for the agent orchestrators.
 *
 * `agentOrchestrator.ts` was 1,647 lines holding four unrelated agents in one
 * object literal. It splits cleanly along the A1/A2/A3/A4 seams it already had as
 * comment banners, and this module is what they all depend on: the draft-id and
 * plan-hash helpers, the confirmation-token codec, and the caller-identity guards.
 *
 * Everything here was previously private to that file. It is exported now because
 * the agents live in separate modules; none of it is part of the public API, which
 * remains the `agentOrchestrator` object.
 */

import {
  TRPCError,
} from "@trpc/server";
import crypto from "node:crypto";
import {
  and,
  eq,
  isNull,
} from "drizzle-orm";
import {
  env,
} from "~/env";
import type {
  TRPCContext,
} from "~/server/api/trpc";
import type {
  agentEventsPublisherDrafts,
  agentNotesVaultDrafts,
  agentOrgAdminDrafts,
  agentProjectManagerDrafts,
  agentTaskPlannerDrafts,
} from "~/server/db/schema";

import {
  type A1Output,
} from "~/server/llm/schemas/a1WorkspaceConciergeSchemas";
import { appError } from "~/server/api/appError";
import type { ResolvedPageContext } from "~/server/llm/prompts/pageContext";
import {
  createLogger,
} from "~/server/logger";

/** Shared scope, so every agent logs under the same name as before the split. */
export const log = createLogger("agent.orchestrator");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type AgentId = "workspace_concierge" | "task_planner" | "notes_vault" | "events_publisher";

export interface AgentDraftInput {
  ctx: TRPCContext;
  agentId: AgentId;
  message: string;
  scope?: {
    orgId?: string | number;
    projectId?: string | number;
  };
  conversationHistory?: Array<{ role: "user" | "assistant"; content: string }>;
  /**
   * What was established in turns that have aged out of the replay window.
   *
   * Produced by `maybeSummarize`. Replayed in front of the recent turns so a long
   * conversation keeps its beginning without the prompt growing without bound.
   */
  conversationSummary?: string | null;
  /**
   * The page the assistant was opened from, already access-checked by
   * `resolvePageContext`. What "this" means when the user says "help me with
   * this"; null or absent when there is nothing to point at.
   */
  pageContext?: ResolvedPageContext | null;
  /** Cancels the upstream model call when the client disconnects. */
  signal?: AbortSignal;
  /** Fires as each tool starts, so a streaming caller can show real progress. */
  onToolCall?: (name: string) => void;
  /**
   * G-1 — fires with the answer text as it decodes, so the user reads the reply
   * while the rest of the structured object is still being written.
   */
  onAnswerDelta?: (text: string) => void;
}

export interface AgentDraftResult {
  draftId: string;
  /**
   * Always A1's output. It used to be a union with the A2 and A3 plan types,
   * because this entry point also ran a duplicate task planner; that branch was
   * unreachable and is gone, so callers no longer have to narrow.
   */
  outputJson: A1Output;
}

export interface TaskDraftInput {
  ctx: TRPCContext;
  projectId: number;
  message?: string;
}

export interface PdfTaskInput {
  ctx: TRPCContext;
  projectId: number;
  pdfBase64: string;
  fileName?: string;
  message?: string;
}

/**
 * A specialist's model output that did not match its plan schema.
 *
 * The message used to carry the Zod dump (`Invalid A2 plan JSON: [{"code":…`),
 * and a tRPC caller saw it as the error text. The detail goes to the log and
 * rides on `cause` for the evaluation; the message says only what happened.
 */
export function invalidPlanError(agent: string, error: unknown): TRPCError {
  log.warn("plan output did not match its schema", { agent, error: String(error) });
  return new TRPCError({
    code: "BAD_REQUEST",
    message: "The assistant could not produce a valid plan. Please try again.",
    cause: error instanceof Error ? error : new Error(String(error)),
  });
}

/**
 * A Confirm or Apply on a draft in the wrong state.
 *
 * The message keeps the status for the log; the client is told only which of
 * the cases it is (`~/lib/agentActionErrors`), never the raw status.
 */
export function draftStatusError(kind: "confirm" | "apply", status: string): TRPCError {
  const message =
    kind === "confirm"
      ? `Draft is not confirmable (status=${status})`
      : `Draft is not applicable (status=${status})`;
  if (status === "applied") return appError("BAD_REQUEST", "DRAFT_ALREADY_APPLIED", message);
  if (status === "expired") return appError("BAD_REQUEST", "CONFIRMATION_EXPIRED", message);
  if (kind === "apply" && status === "draft") {
    return appError("BAD_REQUEST", "DRAFT_NOT_CONFIRMED", message);
  }
  return appError("BAD_REQUEST", "DRAFT_NOT_CONFIRMABLE", message);
}

export function createDraftId() {
  return `draft_${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

export function requireUserId(ctx: TRPCContext): string {
  const userId = ctx.session?.user?.id;
  if (!userId) throw new TRPCError({ code: "UNAUTHORIZED" });
  return userId;
}

export function requireProjectId(scope?: { projectId?: string | number }): number {
  const pid = scope?.projectId;
  if (typeof pid === "number") return pid;
  throw new TRPCError({ code: "BAD_REQUEST", message: "projectId is required" });
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
}

export function computePlanHash(plan: unknown): string {
  return crypto.createHash("sha256").update(stableJson(plan)).digest("hex");
}

export type ConfirmationTokenPayload = {
  userId: string;
  draftId: string;
  planHash: string;
  expiresAt: number;
};

export function mintConfirmationToken(payload: ConfirmationTokenPayload): string {
  const secret = env.AUTH_SECRET;
  if (!secret) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "AUTH_SECRET is not configured" });
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payloadB64).digest("base64url");
  return `${payloadB64}.${sig}`;
}

export function readConfirmationToken(token: string): ConfirmationTokenPayload {
  try {
    const secret = env.AUTH_SECRET;
    if (!secret) throw new Error("AUTH_SECRET is not configured");

    const [payloadB64, sig] = token.split(".");
    if (!payloadB64 || !sig) throw new Error("Malformed token");

    const expected = crypto.createHmac("sha256", secret).update(payloadB64).digest("base64url");
    if (expected.length !== sig.length) throw new Error("Signature mismatch");

    const sigBuf = Buffer.from(sig, "base64url");
    const expectedBuf = Buffer.from(expected, "base64url");
    if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) throw new Error("Signature mismatch");

    const raw = Buffer.from(payloadB64, "base64url").toString("utf8");
    return JSON.parse(raw) as ConfirmationTokenPayload;
  } catch {
    throw appError("BAD_REQUEST", "CONFIRMATION_INVALID", "Invalid confirmation token");
  }
}

// ---------------------------------------------------------------------------
// Claiming a confirmed draft
// ---------------------------------------------------------------------------

/** The five draft tables share their columns; only the enum's name differs. */
type DraftTable =
  | typeof agentTaskPlannerDrafts
  | typeof agentNotesVaultDrafts
  | typeof agentEventsPublisherDrafts
  | typeof agentOrgAdminDrafts
  | typeof agentProjectManagerDrafts;

/**
 * One apply's hold on its draft.
 *
 * Every apply used to check `status === "confirmed"` when it started and write
 * `applied` when it finished, so two requests with the same token — two tabs,
 * a retried request, auto-apply racing the button — both passed the check and
 * both applied: duplicate events, projects, comments and invitations.
 *
 * `take` moves the draft from `confirmed` to `applied` in one conditional
 * statement before anything is written, so exactly one apply gets it. If the
 * apply then fails before it marks the draft done (`appliedAt`), `release`
 * gives the draft back as `confirmed`, so the user can try again rather than
 * being left with a plan that reads as applied and never was.
 */
export class DraftClaim {
  private undo: (() => Promise<void>) | null = null;

  async take(
    ctx: TRPCContext,
    table: DraftTable,
    draft: { id: string; userId: string; confirmationToken: string },
  ): Promise<void> {
    // Typed through one of the five: they are identical as far as these
    // columns go, and drizzle cannot update a union of tables.
    const t = table as typeof agentTaskPlannerDrafts;
    const claimed = await ctx.db
      .update(t)
      .set({ status: "applied", updatedAt: new Date() })
      .where(
        and(
          eq(t.id, draft.id),
          eq(t.userId, draft.userId),
          eq(t.status, "confirmed"),
          eq(t.confirmationToken, draft.confirmationToken),
        ),
      )
      .returning({ id: t.id });

    if (claimed.length === 0) {
      throw appError("CONFLICT", "DRAFT_ALREADY_APPLIED", "This plan is already being applied, or has been.");
    }

    this.undo = async () => {
      await ctx.db
        .update(t)
        .set({ status: "confirmed", updatedAt: new Date() })
        .where(and(eq(t.id, draft.id), eq(t.status, "applied"), isNull(t.appliedAt)));
    };
  }

  /** No-op unless `take` succeeded; safe to call from any failure path. */
  async release(): Promise<void> {
    const undo = this.undo;
    this.undo = null;
    if (undo) await undo();
  }
}

/**
 * Run an apply with a claim on its draft, releasing the claim if it throws.
 *
 * Written as a wrapper so each agent's apply keeps its body as it was and
 * only takes the claim at the point where its checks end and its writes begin.
 *
 * With `transaction`, the whole apply — claim, every write, the apply record —
 * runs in one database transaction: a failure in the second operation leaves
 * nothing of the first behind, and the draft is confirmed again because the
 * claim rolls back with the rest. Only for applies whose every write goes
 * through `ctx.db`: one that also mails, calls an outside calendar or reads
 * through the global client would either keep those effects after a rollback
 * or wait on a connection its own transaction holds.
 */
export function withDraftClaim<I extends { ctx: TRPCContext }, R>(
  run: (input: I, claim: DraftClaim) => Promise<R>,
  opts: { transaction?: boolean } = {},
): (input: I) => Promise<R> {
  return async (input: I) => {
    if (opts.transaction) {
      return input.ctx.db.transaction(async (tx) =>
        run(
          { ...input, ctx: { ...input.ctx, db: tx as unknown as TRPCContext["db"] } },
          new DraftClaim(),
        ),
      );
    }

    const claim = new DraftClaim();
    try {
      return await run(input, claim);
    } catch (err) {
      await claim.release();
      throw err;
    }
  };
}

/**
 * Whether a stored confirmation token can still be applied with, with a minute
 * to spare for the click that follows. Confirming an already confirmed draft
 * hands this one back — a double click gets the same token — and mints a fresh
 * one only when it has run out: handing back an expired token left a plan that
 * could be confirmed but never applied.
 */
export function tokenStillUsable(token: string | null): token is string {
  if (!token) return false;
  try {
    return readConfirmationToken(token).expiresAt - Date.now() > 60_000;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------
