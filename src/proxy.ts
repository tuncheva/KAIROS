import { NextResponse, type NextRequest } from "next/server";

import {
  contentSecurityPolicy,
  cspHeaderName,
  staticSecurityHeaders,
} from "~/server/http/securityHeaders";

/**
 * Centralized Next.js proxy for route protection and security headers.
 *
 * Migrated from middleware.ts → proxy.ts per Next.js 16 deprecation:
 * https://nextjs.org/docs/messages/middleware-to-proxy
 *
 * IMPORTANT: This runs in the Edge Runtime so it CANNOT import Node.js modules
 * (node:crypto, argon2, etc.). Instead of calling the full `auth()` helper we
 * check for the presence of the NextAuth session-token cookie. The actual
 * session validation still happens server-side in `auth()` / `protectedProcedure`.
 *
 * Every response leaves here with the security headers attached — including
 * redirects, so a browser following one still gets the framing and transport
 * rules. See `~/server/http/securityHeaders` for what is set and why the CSP starts in
 * report-only mode.
 */

// Cookie names NextAuth v5 uses (JWT strategy)
const SESSION_COOKIE = "authjs.session-token";
const SECURE_SESSION_COOKIE = "__Secure-authjs.session-token";

// Routes that do NOT require authentication
// `/verify-email` must be reachable without a session: the token in the link *is*
// the credential, and credentials sign-in is refused until it is redeemed, so
// requiring a session here would make confirmation impossible.
// Note recovery is deliberately not here either. It now lives at
// `/notes/[noteId]/recover` under `(app)`, so the shell's own session check
// sends an unauthenticated visitor to sign in with a `callbackUrl` back to the
// form — which is what the page needs anyway, since the PIN it checks belongs
// to a user and every procedure it calls is a `protectedProcedure`.
const PUBLIC_PATHS = new Set([
  "/",
  "/api/auth",
  "/verify-email",
  // Same reason: the two-step sign-in link is opened by someone who is, by
  // definition, not signed in yet — often on a different device.
  "/verify-login",
  // A failed sign-in has, by definition, no session cookie. Gating the page that
  // explains the failure sent it back to `/` with the error code buried in a
  // query string nothing reads — the dead end this page exists to end.
  "/auth-error",
  // The footer and the consent line under the sign-up button link here. A visitor
  // has to be able to read what they are agreeing to *before* they have a session,
  // so these cannot sit behind the cookie gate.
  "/privacy",
  "/terms",
  "/security",
  "/about",
  // The AI evaluation results are part of the project page a reviewer opens
  // without an account, so they sit with /about rather than behind sign-in.
  "/about/evaluation",
  "/contact",
  "/careers",
  // The one marketing page that was missing, and the expensive one to miss: a
  // visitor with no account was bounced to sign-in, so nobody could read the
  // prices without first becoming a user. `PricingPage` reads the session and
  // `PricingTable` takes a `signedIn` prop precisely because it expects to be
  // rendered for someone who is not — the page was written to be public and
  // only this list disagreed.
  "/pricing",
]);

/**
 * File extensions that belong to static assets.
 *
 * The rule here used to be `pathname.includes(".")`, which treated *any* path
 * containing a dot as public — so a route like `/orgs/acme.co/settings` skipped the
 * session check entirely. Matching a known extension at the end of the path is the
 * same convenience without the hole.
 *
 * This is defence in depth rather than the real gate: `protectedProcedure` and
 * `auth()` authorize every request that matters. The Edge runtime cannot call
 * `auth()`, so this file can only ever check for the presence of a cookie.
 */
const STATIC_ASSET_EXTENSIONS = new Set([
  "ico", "png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "bmp",
  "css", "js", "mjs", "map",
  "woff", "woff2", "ttf", "otf", "eot",
  "json", "txt", "xml", "webmanifest",
  "mp4", "webm", "mp3", "wav", "ogg",
  "pdf",
]);

function isStaticAsset(pathname: string): boolean {
  const lastSegment = pathname.slice(pathname.lastIndexOf("/") + 1);
  const dot = lastSegment.lastIndexOf(".");
  if (dot <= 0) return false;
  return STATIC_ASSET_EXTENSIONS.has(lastSegment.slice(dot + 1).toLowerCase());
}

function isPublicPath(pathname: string): boolean {
  if (PUBLIC_PATHS.has(pathname)) return true;
  // An event page is meant to be pasted into a group chat. Gating it behind the
  // session cookie would mean every shared link greeted the person who received
  // it with a sign-in wall, which is the opposite of what publishing is for.
  if (pathname.startsWith("/events/")) return true;
  /* "Don't send me invitations again", from an invitation email. The person
     clicking it usually has no account; the signed token in the path is the
     credential, and it can only ever suppress, never read. */
  if (pathname.startsWith("/invite-optout/")) return true;
  if (pathname.startsWith("/api/invite-optout/")) return true;
  if (pathname.startsWith("/api/auth")) return true;
  if (pathname.startsWith("/api/trpc")) return true;
  if (pathname.startsWith("/api/account-switch")) return true;
  if (pathname.startsWith("/api/uploadthing")) return true;
  /* The subscribable calendar feed. Google, Apple and Outlook fetch it from
     their own servers on their own schedule, so there is no cookie to gate on
     — the 64-character token in the path is the credential, and the route
     checks it before it reads anything. */
  if (pathname.startsWith("/api/calendar/feed/")) return true;
  // Machine-to-machine routes. These carry no session cookie by design — they
  // authenticate with the shared ws credential, compared in constant time inside
  // the route handler, and a missing credential closes them rather than opening
  // them.
  // Without this the cookie gate redirected the ws-server's scheduler POST to
  // `/`, which fetch followed to a 200 HTML page — so every tick logged
  // "could not reach the app" while the app was up and the sweep never ran.
  if (pathname.startsWith("/api/internal")) return true;
  // The Stripe webhook. Stripe POSTs from its own servers with no cookie, so the
  // session gate would bounce every delivery to `/` as a 307 — and Stripe does
  // not follow redirects, it records a failed delivery, retries for three days
  // and then disables the endpoint. Since the webhook is the *only* place a plan
  // is granted, that failure is silent and total: checkout takes the money and
  // nobody is ever upgraded. The signature check inside the route is the real
  // gate here, and it is strictly stronger than a cookie.
  if (pathname.startsWith("/api/stripe/webhook")) return true;
  if (pathname.startsWith("/_next")) return true;
  if (isStaticAsset(pathname)) return true;
  return false;
}

/**
 * A fresh nonce per response.
 *
 * `crypto.getRandomValues` rather than `node:crypto`, because this file runs on
 * the Edge runtime where the Node built-ins are unavailable.
 */
function generateNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * Attach the security headers to a response.
 *
 * The nonce also goes back on the response as `x-nonce`. Next.js reads the nonce
 * out of the CSP header to stamp its own generated script tags; `x-nonce` is for
 * our own inline scripts, which read it via `headers()` in a server component
 * (see the theme-flash script in `src/app/layout.tsx`).
 */
function withSecurityHeaders(
  response: NextResponse,
  nonce: string,
  https: boolean,
): NextResponse {
  for (const { key, value } of staticSecurityHeaders()) {
    response.headers.set(key, value);
  }
  response.headers.set(cspHeaderName(), contentSecurityPolicy(nonce, { https }));
  response.headers.set("x-nonce", nonce);
  return response;
}

/**
 * Whether the browser reached us over HTTPS.
 *
 * Behind a TLS-terminating proxy the socket is plain HTTP, so the proxy's
 * `x-forwarded-proto` decides; a configured `https:` app URL counts too, since
 * then an HTTPS origin exists for the browser to upgrade to.
 */
function isHttpsRequest(req: NextRequest): boolean {
  const forwarded = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  if (forwarded) return forwarded === "https";
  if (req.nextUrl.protocol === "https:") return true;
  return process.env.NEXT_PUBLIC_APP_URL?.startsWith("https:") ?? false;
}

/**
 * Send a signed-out visitor to `/` to sign in, with the page they asked for —
 * query included — in `callbackUrl`.
 *
 * The `Location` has to be absolute. Next runs this function inside its own
 * adapter, which parses a redirect with `new URL(location)` and no base, so the
 * relative `/?callbackUrl=…` this used to send threw `TypeError: Invalid URL`
 * and every signed-out request for a page ended in a 500 instead of the sign-in
 * screen.
 *
 * The origin is `req.nextUrl.origin`, which is the server's own address
 * (`http://<HOSTNAME>:<PORT>`), not the `Host` header. That is what keeps a
 * reverse proxy safe: Next's router rewrites a redirect to its own origin back
 * into a path before the response leaves the server, so the browser still gets
 * a relative `Location` and resolves it against the public domain it is on.
 */
function redirectToSignIn(req: NextRequest): NextResponse {
  const { pathname, search } = req.nextUrl;
  const target = new URL("/", req.nextUrl.origin);
  target.searchParams.set("callbackUrl", pathname + search);
  return NextResponse.redirect(target, 307);
}

/**
 * Whether the path is an API route rather than a page.
 *
 * An API caller is a `fetch` or `EventSource`, not a person at an address bar.
 * Sent to the sign-in page it would follow the redirect and get HTML where it
 * expects JSON — a `POST /api/ai/chat` even turns into a `POST /` — so it is
 * answered with the 401 the route handlers give for a session that fails
 * `auth()`.
 */
function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

function unauthorized(): NextResponse {
  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}

export default function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const nonce = generateNonce();
  const https = isHttpsRequest(req);

  // Forward the nonce on the *request* too, so server components rendering this
  // request can read it out of `headers()`.
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-nonce", nonce);

  const proceed = () =>
    withSecurityHeaders(
      NextResponse.next({ request: { headers: requestHeaders } }),
      nonce,
      https,
    );

  if (isPublicPath(pathname)) {
    return proceed();
  }

  // Check for session cookie (works for both dev http and prod https)
  const hasSession =
    req.cookies.has(SESSION_COOKIE) || req.cookies.has(SECURE_SESSION_COOKIE);

  if (!hasSession) {
    const response = isApiPath(pathname) ? unauthorized() : redirectToSignIn(req);
    return withSecurityHeaders(response, nonce, https);
  }

  return proceed();
}

export const config = {
  // Match all routes except static files and Next.js internals
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\..*).*)"],
};
