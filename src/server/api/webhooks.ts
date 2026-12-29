/**
 * Outbound webhooks: signing, delivery, and knowing when to stop.
 *
 * The complement to API keys — those let something call in, these let the product
 * call out. What makes this more than `fetch` is everything around the request:
 *
 * **Signed.** The receiver has no other way to know a POST came from us. HMAC-
 * SHA256 over `{timestamp}.{body}`, with the timestamp inside the signed material
 * so a captured delivery cannot be replayed against the endpoint a week later.
 *
 * **Bounded.** A user-supplied URL is a request this server makes on someone
 * else's behalf, which is an SSRF surface. The URL is validated at the boundary,
 * the host is resolved and every address checked at delivery (and the socket
 * connects only to what was checked), the request has a hard timeout, and of the
 * response only the status code is kept.
 *
 * **Self-limiting.** Failures are counted and a persistently dead endpoint is
 * disabled. A webhook that posts to a gone host on every workspace change is an
 * outbound flood nobody asked for, and the person who suffers is whoever owns the
 * address that replaced it.
 */

import "server-only";

import dns from "node:dns";
import https from "node:https";
import net from "node:net";

import { and, eq } from "drizzle-orm";

import { db } from "~/server/db";
import { webhookDeliveries, webhooks } from "~/server/db/schema";
import { createLogger } from "~/server/logger";

import {
  generateWebhookSecret,
  isAllowedWebhookUrl,
  isPublicAddress,
  signPayload,
} from "./webhookSecurity";

// Re-exported so callers have one import site for "webhooks", and so moving the
// pure half out is not a change every consumer has to notice.
export { generateWebhookSecret, isAllowedWebhookUrl, signPayload };

const log = createLogger("api.webhooks");

/** Attempts per delivery, including the first. */
const MAX_ATTEMPTS = 3;

/** Backoff before each retry, in ms. Short: nobody is waiting, but nothing queues. */
const RETRY_DELAYS_MS = [500, 2_000];

/** Per-attempt timeout. A slow endpoint must not hold a connection open. */
const TIMEOUT_MS = 5_000;

/** Consecutive failed deliveries before the webhook is switched off. */
const MAX_FAILURES = 10;

export interface DeliveryOutcome {
  ok: boolean;
  statusCode: number | null;
  attempts: number;
  detail: string | null;
}

/** Resolves a hostname to every address it has. Replaceable in tests. */
type Resolver = (hostname: string) => Promise<{ address: string; family: number }[]>;

const systemResolver: Resolver = (hostname) =>
  dns.promises.lookup(hostname, { all: true, verbatim: true });

let resolveHost: Resolver = systemResolver;

/** Test seam: answer DNS lookups for deliveries; `null` restores the system resolver. */
export function __setWebhookResolver(resolver: Resolver | null): void {
  resolveHost = resolver ?? systemResolver;
}

class BlockedAddressError extends Error {
  readonly code = "EWEBHOOKBLOCKED";
}

/**
 * The `lookup` the socket connects with. It resolves the name once, refuses the
 * delivery if *any* address is not public, and hands the socket exactly the
 * addresses it checked — so the connection cannot land somewhere the check did
 * not see, however the DNS answer changes in between.
 */
function checkedLookup(
  hostname: string,
  options: { all?: boolean },
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | { address: string; family: number }[],
    family?: number,
  ) => void,
): void {
  resolveHost(hostname).then(
    (addresses) => {
      if (addresses.length === 0) {
        callback(Object.assign(new Error("no address"), { code: "ENOTFOUND" }), "");
        return;
      }
      if (addresses.some((a) => !isPublicAddress(a.address))) {
        callback(new BlockedAddressError("non-public address"), "");
        return;
      }
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0]!.address, addresses[0]!.family);
    },
    (err: NodeJS.ErrnoException) => callback(err, ""),
  );
}

const BLOCKED_DETAIL = "Refused: the host resolves to a private or internal address.";

/** What the delivery log says about a failed request: never the receiver's words. */
function describeFailure(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "EWEBHOOKBLOCKED") return BLOCKED_DETAIL;
  if (code === "ETIMEDOUT") return "Timed out.";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "The host could not be resolved.";
  if (code === "ECONNREFUSED") return "The connection was refused.";
  if (
    (typeof code === "string" && code.startsWith("ERR_TLS")) ||
    code === "CERT_HAS_EXPIRED" ||
    code === "DEPTH_ZERO_SELF_SIGNED_CERT"
  ) {
    return "The TLS certificate was not accepted.";
  }
  return "The request failed.";
}

async function attemptOnce(input: {
  url: string;
  secret: string;
  event: string;
  body: string;
}): Promise<{ ok: boolean; statusCode: number | null; detail: string | null }> {
  const timestamp = Date.now();
  const signature = signPayload({
    secret: input.secret,
    timestamp,
    body: input.body,
  });

  // Rows from before a tightening of the URL rule are re-checked here.
  if (!isAllowedWebhookUrl(input.url)) {
    return { ok: false, statusCode: null, detail: describeFailure({ code: "EWEBHOOKBLOCKED" }) };
  }
  const url = new URL(input.url);
  const literal = url.hostname.replace(/^\[|\]$/g, "");
  // An IP literal never reaches `lookup`, so it is checked here.
  if (net.isIP(literal) && !isPublicAddress(literal)) {
    return { ok: false, statusCode: null, detail: describeFailure({ code: "EWEBHOOKBLOCKED" }) };
  }

  return new Promise((resolve) => {
    const request = https.request(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(input.body),
          "X-Kairos-Event": input.event,
          "X-Kairos-Timestamp": String(timestamp),
          "X-Kairos-Signature": `sha256=${signature}`,
          "User-Agent": "KAIROS-Webhook/1",
        },
        lookup: checkedLookup as unknown as typeof dns.lookup,
        // `https.request` never follows redirects: a 302 to a private address
        // is recorded as a 302, not walked.
      },
      (response) => {
        // Only the status is kept. The body is the receiver's to say, and the
        // delivery log is shown to the user — keeping it would turn a webhook
        // into a way to read whatever the server can reach.
        response.resume();
        clearTimeout(timer);
        const status = response.statusCode ?? null;
        resolve({ ok: status !== null && status >= 200 && status < 300, statusCode: status, detail: null });
      },
    );

    const timer = setTimeout(() => {
      request.destroy(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }));
    }, TIMEOUT_MS);

    request.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, statusCode: null, detail: describeFailure(err) });
    });

    request.end(input.body);
  });
}

/** Exposed for tests: one delivery attempt, without retries or the database. */
export const __attemptWebhook = attemptOnce;

/** Whether a failure is worth trying again. */
function isRetryable(statusCode: number | null): boolean {
  // A network error or timeout has no status and is worth a retry.
  if (statusCode === null) return true;
  // 4xx means the receiver understood and refused — retrying will refuse again,
  // and hammering an endpoint that said "no" is how a webhook gets blocked.
  // 429 is the exception: it is an explicit "later".
  if (statusCode === 429) return true;
  return statusCode >= 500;
}

/**
 * Deliver one event to one webhook, with retries, and record what happened.
 *
 * Never throws. A dispatch failure must not propagate into whatever workspace
 * operation triggered it — a user creating a task should not see an error because
 * their own webhook endpoint is down.
 */
export async function deliverWebhook(input: {
  webhookId: number;
  url: string;
  secret: string;
  event: string;
  payload: unknown;
  failureCount: number;
}): Promise<DeliveryOutcome> {
  const body = JSON.stringify({
    event: input.event,
    createdAt: new Date().toISOString(),
    data: input.payload,
  });

  let attempts = 0;
  let last = { ok: false, statusCode: null as number | null, detail: null as string | null };

  for (let i = 0; i < MAX_ATTEMPTS; i += 1) {
    attempts += 1;
    last = await attemptOnce({
      url: input.url,
      secret: input.secret,
      event: input.event,
      body,
    });

    if (last.ok) break;
    // A refused address will be refused again.
    if (last.detail === BLOCKED_DETAIL) break;
    if (!isRetryable(last.statusCode)) break;

    const delay = RETRY_DELAYS_MS[i];
    if (delay === undefined) break;
    await new Promise((r) => setTimeout(r, delay));
  }

  await db.insert(webhookDeliveries).values({
    webhookId: input.webhookId,
    event: input.event,
    statusCode: last.statusCode,
    attempts,
    detail: last.detail,
    ok: last.ok,
  });

  if (last.ok) {
    // Only write on a change: a healthy webhook should not issue an update per
    // delivery to say its failure count is still zero.
    if (input.failureCount > 0) {
      await db
        .update(webhooks)
        .set({ failureCount: 0, updatedAt: new Date() })
        .where(eq(webhooks.id, input.webhookId));
    }
  } else {
    const failures = input.failureCount + 1;
    const disable = failures >= MAX_FAILURES;

    await db
      .update(webhooks)
      .set({
        failureCount: failures,
        ...(disable ? { enabled: false } : {}),
        updatedAt: new Date(),
      })
      .where(eq(webhooks.id, input.webhookId));

    if (disable) {
      log.warn("webhook disabled after repeated failures", {
        webhookId: input.webhookId,
        failures,
      });
    }
  }

  return { ...last, attempts };
}

/**
 * Fan an event out to a user's enabled webhooks.
 *
 * Fire-and-forget from the caller's point of view, and sequential rather than
 * parallel: a user with several webhooks is not worth several simultaneous
 * outbound connections from a request handler, and the ordering makes the
 * delivery log readable.
 */
export async function dispatchEvent(input: {
  userId: string;
  event: string;
  payload: unknown;
}): Promise<void> {
  const rows = await db
    .select({
      id: webhooks.id,
      url: webhooks.url,
      secret: webhooks.secret,
      events: webhooks.events,
      failureCount: webhooks.failureCount,
    })
    .from(webhooks)
    // A webhook switched off — by its owner, or after `MAX_FAILURES` — gets nothing.
    .where(and(eq(webhooks.userId, input.userId), eq(webhooks.enabled, true)));

  for (const row of rows) {
    // An empty filter means everything — the useful default for someone wiring up
    // their first webhook, who does not yet know the event names.
    const wanted = row.events
      .split(",")
      .map((e) => e.trim())
      .filter(Boolean);
    if (wanted.length && !wanted.includes(input.event)) continue;

    try {
      await deliverWebhook({
        webhookId: row.id,
        url: row.url,
        secret: row.secret,
        event: input.event,
        payload: input.payload,
        failureCount: row.failureCount,
      });
    } catch (err) {
      // `deliverWebhook` does not throw, so this is belt and braces — but a
      // dispatch loop that can abort halfway would silently skip every webhook
      // after the one that failed.
      log.error("webhook dispatch threw", { webhookId: row.id, err });
    }
  }
}

/**
 * The events a webhook receives. Each is sent to the webhooks of the person
 * whose action caused it — never to anyone else's — so a payload carries nothing
 * that person could not already see.
 */
export const WEBHOOK_EVENTS = [
  "task.created",
  "task.status_changed",
  "project.created",
  "event.created",
] as const;

export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/**
 * Send an event to the actor's webhooks without holding up the request.
 *
 * Delivery can take several seconds (retries, a slow receiver), and a webhook
 * failing must never fail the action that caused it, so this neither awaits nor
 * throws.
 */
export function emitWebhookEvent(input: {
  userId: string;
  event: WebhookEvent;
  payload: Record<string, unknown>;
}): void {
  void dispatchEvent(input).catch((err: unknown) => {
    log.error("webhook dispatch failed", { event: input.event, err });
  });
}

/** Exposed for tests. */
export const WEBHOOK_LIMITS = {
  maxAttempts: MAX_ATTEMPTS,
  maxFailures: MAX_FAILURES,
  timeoutMs: TIMEOUT_MS,
} as const;
