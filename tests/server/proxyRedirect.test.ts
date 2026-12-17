import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";

import proxy from "~/proxy";

/**
 * Behind a reverse proxy that forwards `Host: localhost:3000`, an absolute
 * redirect built from the request sent visitors of the public domain to
 * localhost. The redirect is relative now, so the browser keeps its own host.
 */
describe("proxy — sign-in redirect", () => {
  it("redirects a signed-out visitor with a relative Location", () => {
    const req = new NextRequest("http://localhost:3000/dashboard?tab=today", {
      headers: { "x-forwarded-proto": "https" },
    });
    const res = proxy(req);

    expect(res.status).toBe(307);
    const location = res.headers.get("location")!;
    expect(location.startsWith("/?")).toBe(true);
    expect(location).not.toContain("localhost");
    expect(new URLSearchParams(location.slice(2)).get("callbackUrl")).toBe("/dashboard?tab=today");
  });

  it("lets a request with a session cookie through", () => {
    const req = new NextRequest("http://localhost:3000/dashboard", {
      headers: { cookie: "__Secure-authjs.session-token=x" },
    });
    expect(proxy(req).headers.get("location")).toBeNull();
  });
});
