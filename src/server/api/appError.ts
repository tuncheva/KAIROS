import { TRPCError } from "@trpc/server";

import { isAgentActionErrorCode, type AgentActionErrorCode } from "~/lib/agentActionErrors";

/**
 * The cause that carries a stable code for the client.
 *
 * A refusal's `message` is written for logs and server-side callers, in
 * English; what the browser should say is decided by the code, translated
 * there. The error formatter in `trpc.ts` copies it to `data.appCode`.
 */
export class AppErrorCause extends Error {
  readonly appCode: AgentActionErrorCode;

  constructor(appCode: AgentActionErrorCode) {
    super(appCode);
    this.name = "AppErrorCause";
    this.appCode = appCode;
  }
}

/** A deliberate refusal with a code the client translates. */
export function appError(
  code: TRPCError["code"],
  appCode: AgentActionErrorCode,
  message: string,
): TRPCError {
  return new TRPCError({ code, message, cause: new AppErrorCause(appCode) });
}

/** The code `appError` attached, or null for any other error. */
export function appCodeOf(error: { cause?: unknown }): AgentActionErrorCode | null {
  const cause = error.cause;
  if (cause instanceof AppErrorCause) return cause.appCode;
  // Duck-typed as well: a cause that crossed a module boundary twice (a test
  // double, a re-bundled chunk) is no longer the same class.
  if (
    typeof cause === "object" &&
    cause !== null &&
    (cause as { name?: unknown }).name === "AppErrorCause" &&
    isAgentActionErrorCode((cause as { appCode?: unknown }).appCode)
  ) {
    return (cause as { appCode: AgentActionErrorCode }).appCode;
  }
  return null;
}
