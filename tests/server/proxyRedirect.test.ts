import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import { adapter } from "next/dist/server/web/adapter";
import { getRelativeURL } from "next/dist/shared/lib/router/utils/relativize-url";

import proxy from "~/proxy";

/**
 * The proxy's answer to a request with no session cookie.
 *
 * Calling `proxy()` directly is not enough: the response is only real once it
 * has been through Next's middleware adapter, which is where a relative
 * `Location` used to throw `TypeError: Invalid URL` and turn every signed-out
 * page load into a 500. So the cases below also run through `adapter()`, the
 * same wrapper `next dev` and `next start` put around this file.
 */

/** Run the proxy the way Next does, and return the response it would send on. */
async function throughNext(
  url: string,
  init: { method?: string; headers?: Record<string, string> } = {},
): Promise<Response> {
  const result = await adapter({
    handler: (req) => Promise.resolve(proxy(req)),
    page: "/",
    request: {
      url,
      method: init.method ?? "GET",
      headers: init.headers ?? {},
      nextConfig: {},
      signal: new AbortController().signal,
    },
  });
  return result.response;
}

describe("proxy — sign-in redirect for a page", () => {
  it("redirects to `/` with an absolute Location that keeps the path and query", () => {
    const req = new NextRequest("http://localhost:3000/dashboard?tab=today");
    const res = proxy(req);

    expect(res.status).toBe(307);
    const location = new URL(res.headers.get("location")!);
    expect(location.origin).toBe("http://localhost:3000");
    expect(location.pathname).toBe("/");
    expect(location.searchParams.get("callbackUrl")).toBe("/dashboard?tab=today");
    // The original query lives only inside callbackUrl, not beside it.
    expect([...location.searchParams.keys()]).toEqual(["callbackUrl"]);
  });

  it("survives Next's middleware adapter instead of throwing Invalid URL", async () => {
    const res = await throughNext("http://localhost:3000/dashboard?tab=today");

    expect(res.status).toBe(307);
    // Since Next 16.5 the adapter itself turns a same-origin redirect back into
    // a path; before, the router did it later. Either way it parses the proxy's
    // `Location` with no base first, which is what has to keep working.
    const location = new URL(res.headers.get("location")!, "http://localhost:3000");
    expect(location.pathname).toBe("/");
    expect(location.searchParams.get("callbackUrl")).toBe("/dashboard?tab=today");
  });

  it("reaches the browser as a path, so a reverse proxy's Host does not leak", async () => {
    // Behind nginx forwarding `Host: localhost:3000`, the server's own origin is
    // localhost. Next turns a redirect to that origin into a path — the adapter
    // since 16.5, the router (`resolve-routes`) before — so the browser
    // resolves it against the public domain it is actually on.
    const initUrl = "http://localhost:3000/projects/7?view=board";
    const res = await throughNext(initUrl, {
      headers: { host: "localhost:3000", "x-forwarded-proto": "https" },
    });

    const sent = getRelativeURL(res.headers.get("location")!, initUrl);
    expect(sent.startsWith("/?")).toBe(true);
    expect(sent).not.toContain("localhost");
    expect(new URLSearchParams(sent.slice(2)).get("callbackUrl")).toBe(
      "/projects/7?view=board",
    );
  });

  it("keeps the security headers on the redirect", () => {
    const res = proxy(new NextRequest("http://localhost:3000/dashboard"));
    expect(res.headers.get("x-frame-options")).not.toBeNull();
    expect(res.headers.get("x-nonce")).not.toBeNull();
  });

  it("lets a request with a session cookie through", () => {
    const req = new NextRequest("http://localhost:3000/dashboard", {
      headers: { cookie: "__Secure-authjs.session-token=x" },
    });
    expect(proxy(req).headers.get("location")).toBeNull();
  });
});

describe("proxy — an API call with no session", () => {
  it("answers POST /api/ai/chat with 401 JSON, not a redirect", async () => {
    const res = await throughNext("http://localhost:3000/api/ai/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
    });

    expect(res.status).toBe(401);
    expect(res.headers.get("location")).toBeNull();
    expect(await res.json()).toEqual({ error: "Unauthorized" });
  });

  it("answers a GET API route the same way", () => {
    const res = proxy(new NextRequest("http://localhost:3000/api/ws/token"));
    expect(res.status).toBe(401);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("x-nonce")).not.toBeNull();
  });

  it("leaves the session check to the route when a cookie is present", () => {
    const req = new NextRequest("http://localhost:3000/api/ai/chat", {
      method: "POST",
      headers: { cookie: "authjs.session-token=x" },
    });
    const res = proxy(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });

  it("does not gate the public machine-to-machine routes", () => {
    const res = proxy(
      new NextRequest("http://localhost:3000/api/stripe/webhook", { method: "POST" }),
    );
    expect(res.status).toBe(200);
  });

  it("lets a signed-out visitor read the about and evaluation pages", () => {
    for (const path of ["/about", "/about/evaluation"]) {
      const res = proxy(new NextRequest(`http://localhost:3000${path}`));
      expect(res.status).toBe(200);
      expect(res.headers.get("location")).toBeNull();
    }
  });
});
