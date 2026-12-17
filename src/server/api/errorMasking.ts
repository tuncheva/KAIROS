import type { TRPCError } from "@trpc/server";

/** What a client sees in place of an unexpected server error. */
export const GENERIC_INTERNAL_ERROR_MESSAGE =
  "Something went wrong on our side. Please try again.";

/**
 * True when the error is an unexpected exception that tRPC wrapped, rather
 * than a `TRPCError` a procedure threw on purpose.
 *
 * tRPC turns anything that is not a `TRPCError` (a Postgres driver error, a
 * `TypeError`, a failed fetch) into `INTERNAL_SERVER_ERROR` whose message is
 * copied from the cause. That copied message is what leaked: an unauthenticated
 * call to a public procedure returned the raw driver error, Supabase pooler user
 * name included. A deliberate `TRPCError` carries a message written for the
 * person reading it ("Could not start checkout."), which differs from its cause
 * when it has one, so it is kept.
 */
export function isUnexpectedInternalError(error: TRPCError): boolean {
  if (error.code !== "INTERNAL_SERVER_ERROR") return false;
  const cause = error.cause;
  if (!cause) return false;
  return error.message === cause.message;
}

/**
 * The message to send to the client for this error.
 *
 * Masked only in production: in development the raw message is the fastest way
 * to the bug. The original is never lost — the tRPC route handler logs it
 * server-side in every environment.
 */
export function clientErrorMessage(error: TRPCError, isProduction: boolean): string {
  if (isProduction && isUnexpectedInternalError(error)) {
    return GENERIC_INTERNAL_ERROR_MESSAGE;
  }
  return error.message;
}
