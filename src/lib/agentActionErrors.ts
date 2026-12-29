/**
 * Why a Confirm, Apply or Undo on an agent's plan was refused, as the chat may
 * say it.
 *
 * The chat's buttons used to put the server's `err.message` in the bubble —
 * "Draft is not applicable (status=applied)", "Confirmation token expired" —
 * English sentences, some with internal state in them, in a Bulgarian
 * interface. The server now attaches one of these codes to every refusal it
 * means (`data.appCode` on the client, see `~/server/api/appError`), and each
 * has a line under the `agentActionErrors` namespace. The English message is
 * kept for logs and server-side callers; the browser never shows it.
 *
 * A refusal without a code falls back on the tRPC code (a permission check
 * deep in `authz.ts`, a rate limit), and anything else reads as the generic
 * line — never as raw text.
 */

export const AGENT_ACTION_ERROR_CODES = [
  /** No such draft, or it belongs to someone else. */
  "DRAFT_NOT_FOUND",
  /** Confirm on a plan that was already applied (or is being applied). */
  "DRAFT_ALREADY_APPLIED",
  /** Confirm on a plan in any other state than a fresh draft. */
  "DRAFT_NOT_CONFIRMABLE",
  /** Apply on a plan nobody confirmed. */
  "DRAFT_NOT_CONFIRMED",
  /** The confirmation is older than its ten minutes. */
  "CONFIRMATION_EXPIRED",
  /** The token is for another user, another draft, or was replaced. */
  "CONFIRMATION_INVALID",
  /** The plan changed between Confirm and Apply. */
  "PLAN_CHANGED",
  /** The plan has no operation left to apply. */
  "PLAN_EMPTY",
  /** The plan touches a project the agent may no longer change. */
  "OUT_OF_SCOPE",
  /** Undo: nothing was applied for that plan. */
  "UNDO_NOTHING_APPLIED",
  /** Undo: already undone. */
  "UNDO_ALREADY_DONE",
  /** Undo: the ten-minute window has passed. */
  "UNDO_WINDOW_PASSED",
  /** Undo: the user may no longer change a project the plan touched. */
  "UNDO_FORBIDDEN",
  /** Undo is a Pro feature. */
  "UNDO_NOT_IN_PLAN",
] as const;

export type AgentActionErrorCode = (typeof AGENT_ACTION_ERROR_CODES)[number];

/** Lines for refusals that came without an app code, by tRPC code. */
export const AGENT_ACTION_FALLBACK_KEYS = {
  FORBIDDEN: "FORBIDDEN",
  UNAUTHORIZED: "UNAUTHORIZED",
  TOO_MANY_REQUESTS: "TOO_MANY_REQUESTS",
} as const;

export const AGENT_ACTION_GENERIC_KEY = "GENERIC";

export function isAgentActionErrorCode(value: unknown): value is AgentActionErrorCode {
  return (
    typeof value === "string" &&
    (AGENT_ACTION_ERROR_CODES as readonly string[]).includes(value)
  );
}

/**
 * The `agentActionErrors` key for a failed mutation.
 *
 * Takes `unknown` because it is called from `catch (err)`: a `TRPCClientError`
 * carries `data.appCode` and `data.code`; a network failure or a thrown string
 * carries neither and gets the generic line.
 */
export function agentActionErrorKey(err: unknown): string {
  const data =
    typeof err === "object" && err !== null && "data" in err
      ? (err as { data?: { appCode?: unknown; code?: unknown } | null }).data
      : undefined;

  if (isAgentActionErrorCode(data?.appCode)) return data.appCode;

  const code = data?.code;
  if (typeof code === "string" && code in AGENT_ACTION_FALLBACK_KEYS) {
    return AGENT_ACTION_FALLBACK_KEYS[code as keyof typeof AGENT_ACTION_FALLBACK_KEYS];
  }
  return AGENT_ACTION_GENERIC_KEY;
}

/** Every key `agentActionErrorKey` can return, for the translation tests. */
export const AGENT_ACTION_ERROR_KEYS: readonly string[] = [
  ...AGENT_ACTION_ERROR_CODES,
  ...Object.values(AGENT_ACTION_FALLBACK_KEYS),
  AGENT_ACTION_GENERIC_KEY,
];
