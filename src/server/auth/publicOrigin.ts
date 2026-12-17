/**
 * The origin Auth.js builds its own URLs from.
 *
 * With no `AUTH_URL`, Auth.js takes the origin from each request: the
 * `x-forwarded-host` / `Host` header and the `x-forwarded-proto` header, or the
 * socket's protocol when that header is missing. Behind a reverse proxy that is
 * exactly what goes wrong on a real domain:
 *
 *  - A proxy that terminates TLS and does not send `X-Forwarded-Proto` makes the
 *    app see `http:`. The Google `redirect_uri` becomes
 *    `http://<domain>/api/auth/callback/google`, which is not the registered
 *    `https://` URI, so Google answers `redirect_uri_mismatch` (and refuses plain
 *    `http` for any non-localhost host anyway). The session cookies also lose
 *    their `__Secure-` prefix.
 *  - A proxy that forwards `Host: localhost:3000` (nginx's default for
 *    `proxy_pass http://localhost:3000`) makes the `redirect_uri` point at
 *    localhost, so after Google the browser is sent to a machine that is not the
 *    server.
 *
 * `AUTH_URL` pins the origin, and `NEXT_PUBLIC_APP_URL` is already the public
 * address every other absolute link (Stripe, calendar, push, ws CORS) is built
 * from. So in production an unset `AUTH_URL` takes it from there. Development
 * keeps per-request detection: sign-in from a LAN address or a second port
 * should keep working without editing `.env`.
 */
export function resolveAuthUrl(
  source: Record<string, string | undefined>,
): string | undefined {
  const explicit = source.AUTH_URL ?? source.NEXTAUTH_URL;
  if (explicit) return explicit;
  if (source.NODE_ENV !== "production") return undefined;

  const appUrl = source.NEXT_PUBLIC_APP_URL;
  if (!appUrl) return undefined;
  try {
    return new URL(appUrl).origin;
  } catch {
    return undefined;
  }
}

/** Write the resolved origin to `process.env.AUTH_URL`, where Auth.js reads it per request. */
export function applyAuthUrlDefault(): void {
  const resolved = resolveAuthUrl({
    ...process.env,
    // Spelled out so a value inlined at build time still counts when the
    // runtime environment does not carry it.
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
  });
  if (resolved && !process.env.AUTH_URL && !process.env.NEXTAUTH_URL) {
    process.env.AUTH_URL = resolved;
  }
}
