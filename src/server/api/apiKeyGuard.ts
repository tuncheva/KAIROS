/**
 * What a request authenticated by an API key may do.
 *
 * A key resolves to the same session shape as a browser (see `createTRPCContext`
 * in `~/server/api/trpc`), which on its own made it a full stand-in for the
 * password and the second factor. Three limits now apply on top, only to
 * key-authenticated calls:
 *
 * 1. **Account-level procedures are refused.** Settings (including deleting all
 *    data), sign-in and password flows, billing, and key management stay behind
 *    a real sign-in, so a leaked key cannot lock the owner out, mint itself a
 *    successor or wipe the account.
 * 2. **The plan is checked on every call.** Keys are a Pro feature; when the
 *    owner's plan no longer includes `apiAccess`, their keys stop working
 *    rather than outliving the subscription.
 * 3. **Each key has its own rate limit**, `API_KEY_REQUESTS_PER_MINUTE`, apart
 *    from any limit on the owner's browser use.
 */

import "server-only";

import { TRPCError } from "@trpc/server";

import { readWindow, recordHit } from "~/server/security/slidingWindow";

/** Routers a key cannot reach at all. */
export const API_KEY_BLOCKED_ROUTERS = ["settings", "auth", "billing"] as const;

/** Single procedures a key cannot reach: managing keys themselves. */
export const API_KEY_BLOCKED_PROCEDURES = [
  "integration.keys",
  "integration.createKey",
  "integration.revokeKey",
] as const;

export const API_KEY_REQUESTS_PER_MINUTE = 120;
const WINDOW_MS = 60_000;

/** Whether a key-authenticated call may run the procedure at `path`. */
export function apiKeyMayCall(path: string): boolean {
  const router = path.split(".")[0] ?? "";
  if ((API_KEY_BLOCKED_ROUTERS as readonly string[]).includes(router)) return false;
  return !(API_KEY_BLOCKED_PROCEDURES as readonly string[]).includes(path);
}

/**
 * Enforce all three limits; throws FORBIDDEN or TOO_MANY_REQUESTS.
 *
 * `hasApiAccess` is passed in rather than imported so this module stays free of
 * the billing code and its database reads, which keeps it unit-testable.
 */
export async function enforceApiKeyLimits(input: {
  path: string;
  apiKeyId: number;
  hasApiAccess: () => Promise<boolean>;
  now?: number;
}): Promise<void> {
  if (!apiKeyMayCall(input.path)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "This action needs a signed-in session; API keys cannot perform it.",
    });
  }

  if (!(await input.hasApiAccess())) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "API access is a Pro feature. This key stops working while the plan does not include it.",
    });
  }

  const now = input.now ?? Date.now();
  const key = `apikey:${input.apiKeyId}`;
  const { count } = await readWindow(key, WINDOW_MS, now);
  if (count >= API_KEY_REQUESTS_PER_MINUTE) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: `This API key is limited to ${API_KEY_REQUESTS_PER_MINUTE} requests per minute.`,
    });
  }
  await recordHit(key, WINDOW_MS, now);
}
