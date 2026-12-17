import { createLogger } from "~/server/logger";

const log = createLogger("auth");

/**
 * The origin Auth.js builds its own URLs from.
 *
 * With no `AUTH_URL`, Auth.js takes the origin from each request: the
 * `x-forwarded-host` / `Host` header and the `x-forwarded-proto` header, or the
 * socket's protocol when that header is missing. Behind a self-hosted reverse
 * proxy that can go wrong: a missing `X-Forwarded-Proto` yields an `http://`
 * redirect_uri, and a forwarded `Host: localhost:3000` a localhost one. Google
 * then refuses the sign-in, or sends the browser to localhost.
 *
 * So, in production:
 *
 *  - An explicit `AUTH_URL` / `NEXTAUTH_URL` wins, unless it is a loopback
 *    address. A localhost value copied from a development `.env` into the
 *    hosting dashboard pinned every Google sign-in on the real domain to
 *    `http://localhost:3000/api/auth/callback/google`; it is dropped with a
 *    warning and the origin is detected per request instead.
 *  - On Vercel nothing is pinned: Vercel sends correct forwarding headers, and
 *    pinning would send sign-in on every preview deployment to production.
 *  - Elsewhere an unset `AUTH_URL` defaults to the origin of
 *    `NEXT_PUBLIC_APP_URL`, again unless that is a loopback address.
 *
 * Development keeps per-request detection: sign-in from a LAN address or a
 * second port should keep working without editing `.env`.
 */
export function resolveAuthUrl(
  source: Record<string, string | undefined>,
): string | undefined {
  const production = source.NODE_ENV === "production";

  const explicit = source.AUTH_URL ?? source.NEXTAUTH_URL;
  if (explicit && !(production && isLoopback(explicit))) return explicit;
  if (!production) return undefined;
  if (source.VERCEL) return undefined;

  const appUrl = source.NEXT_PUBLIC_APP_URL;
  if (!appUrl || isLoopback(appUrl)) return undefined;
  try {
    return new URL(appUrl).origin;
  } catch {
    return undefined;
  }
}

/** True for a URL whose host is this machine — never a public sign-in address. */
export function isLoopback(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return (
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname === "[::1]" ||
      hostname.startsWith("127.")
    );
  } catch {
    return false;
  }
}

/**
 * Write the resolved origin to `process.env.AUTH_URL`, where Auth.js reads it
 * at init and on every request.
 */
export function applyAuthUrlDefault(): void {
  const source = {
    ...process.env,
    // Spelled out so a value inlined at build time still counts when the
    // runtime environment does not carry it.
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
  };
  const resolved = resolveAuthUrl(source);

  if (source.NODE_ENV === "production") {
    for (const name of ["AUTH_URL", "NEXTAUTH_URL"] as const) {
      const value = process.env[name];
      if (value && isLoopback(value)) {
        log.warn(`ignoring ${name}: a loopback address cannot be the public sign-in origin`, {
          value,
        });
        delete process.env[name];
      }
    }
    if (source.NEXT_PUBLIC_APP_URL && isLoopback(source.NEXT_PUBLIC_APP_URL)) {
      log.warn(
        "NEXT_PUBLIC_APP_URL is a loopback address in production; links built from it (Stripe, calendar, push) will point at localhost",
        { value: source.NEXT_PUBLIC_APP_URL },
      );
    }
  }

  if (resolved && !process.env.AUTH_URL && !process.env.NEXTAUTH_URL) {
    process.env.AUTH_URL = resolved;
  }
}
