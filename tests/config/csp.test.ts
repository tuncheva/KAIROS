import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";

import {
  THEME_INIT_SCRIPT,
  THEME_INIT_SCRIPT_HASH,
  THEME_INIT_SCRIPT_SHA256,
} from "~/server/http/themeInitScript";
import {
  contentSecurityPolicy,
  cspHeaderName,
  isCspEnforced,
  staticSecurityHeaders,
} from "~/server/http/securityHeaders";
import { OSM_EMBED_URL } from "~/lib/eventLocation";

/**
 * Tests for the Content-Security-Policy.
 *
 * The hash test is the important one: the inline theme script is allowed by hash
 * rather than nonce (see `~/server/http/themeInitScript` for why), and a hash that has
 * drifted from the script silently blocks it. This recomputes the pair, and fails
 * with the value to paste in.
 */

describe("theme init script hash", () => {
  it("matches the script it is supposed to allow", () => {
    const actual = `sha256-${createHash("sha256")
      .update(THEME_INIT_SCRIPT, "utf8")
      .digest("base64")}`;

    expect(
      actual,
      `THEME_INIT_SCRIPT changed. Set THEME_INIT_SCRIPT_HASH to: ${actual}`,
    ).toBe(THEME_INIT_SCRIPT_HASH);
  });

  /**
   * Everything this script decides is something that would otherwise flash.
   *
   * It runs synchronously in <head> precisely so the first painted frame is
   * already correct. The rail is the newest of these and the easiest to lose:
   * `SideNav` reads the same key, and if this line goes away the rail paints
   * open and then snaps shut, dragging every page's `.rail-offset` margin
   * along with it a frame later.
   */
  it("settles theme, accent and rail width before the first paint", () => {
    expect(THEME_INIT_SCRIPT).toContain("localStorage.getItem('theme')");
    expect(THEME_INIT_SCRIPT).toContain("sessionStorage.getItem('user-accent')");
    expect(THEME_INIT_SCRIPT).toContain("kairos:railCollapsed");
    expect(THEME_INIT_SCRIPT).toContain("dataset.railCollapsed");
  });

  it("is single-quoted in the source expression", () => {
    // Unquoted, Chrome reports "invalid source ... It will be ignored" and blocks
    // the script anyway. This was a real bug, caught only by loading the page.
    expect(THEME_INIT_SCRIPT_SHA256).toBe(`'${THEME_INIT_SCRIPT_HASH}'`);
  });
});

describe("contentSecurityPolicy", () => {
  const nonce = "test-nonce";
  const policy = contentSecurityPolicy(nonce);

  it("carries the per-response nonce, which Next reads back for its own scripts", () => {
    expect(policy).toContain(`'nonce-${nonce}'`);
  });

  it("allows the inline theme script by hash", () => {
    expect(policy).toContain(THEME_INIT_SCRIPT_SHA256);
  });

  it("does not allow arbitrary inline script", () => {
    // The whole point: an injected <script> without the nonce or hash must fail.
    const scriptSrc = policy
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.startsWith("script-src"))!;

    expect(scriptSrc).not.toContain("'unsafe-inline'");
  });

  it("refuses framing and plugin content, and pins base-uri", () => {
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("base-uri 'none'");
  });

  it("allows the hosts the app actually loads from", () => {
    // Derived from reading the source: UploadThing, Google avatars.
    for (const host of ["https://uploadthing.com", "https://lh3.googleusercontent.com"]) {
      expect(policy).toContain(host);
    }
  });

  it("lets the OpenStreetMap embed in as a frame and nothing more", () => {
    // The event map is an OSM embed iframe. It needs one frame-src page; its
    // tiles and scripts belong to the frame's own document and must stay out of
    // ours.
    const directive = (name: string) =>
      policy.split("; ").find((d) => d.startsWith(`${name} `)) ?? "";

    expect(directive("frame-src")).toContain(OSM_EMBED_URL);
    for (const name of ["script-src", "img-src", "connect-src"]) {
      expect(directive(name)).not.toContain("openstreetmap");
    }
  });

  it("no longer reaches Google Maps", () => {
    // `@react-google-maps/api` was a dependency with no importer anywhere in the
    // tree, so the policy was opening script-src, img-src, connect-src and
    // frame-src to Google hosts for a feature that did not exist. The map is OSM
    // now; the "Open in Google Maps" link is a plain navigation and needs no CSP.
    for (const host of ["https://maps.googleapis.com", "https://maps.gstatic.com", "google.com/maps"]) {
      expect(policy).not.toContain(host);
    }
  });

  it("no longer reaches a third party to draw invite QR codes", () => {
    // Invite links are bearer credentials for a workspace. They were being handed
    // to api.qrserver.com on every render; the codes are rendered on our own
    // server now, so the host has no business being reachable.
    expect(policy).not.toContain("api.qrserver.com");
  });

  it("names the websocket origin in connect-src", () => {
    // socket.io opens an HTTP poll and a wss upgrade; neither is covered by 'self'
    // when the WS server runs on its own origin.
    const connectSrc = policy
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.startsWith("connect-src"))!;

    expect(connectSrc).toMatch(/ws:\/\/|wss:\/\//);
  });

  it("keeps style-src loose, and says so", () => {
    // GSAP and Tailwind arbitrary values write inline styles and there is no nonce
    // path for style attributes. Pinned as a deliberate exception.
    expect(policy).toContain("style-src 'self' 'unsafe-inline'");
  });
});

describe("enforcement mode", () => {
  it("picks the header name from the enforcement flag", () => {
    expect(cspHeaderName()).toBe(
      isCspEnforced()
        ? "Content-Security-Policy"
        : "Content-Security-Policy-Report-Only",
    );
  });
});

describe("staticSecurityHeaders", () => {
  it("sets the headers that need no per-request value", () => {
    const headers = new Map(staticSecurityHeaders().map((h) => [h.key, h.value]));

    expect(headers.get("X-Frame-Options")).toBe("DENY");
    expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(headers.get("Strict-Transport-Security")).toContain("max-age=");
  });

  it("does not send HSTS preload, which is a one-way door", () => {
    const hsts = staticSecurityHeaders().find(
      (h) => h.key === "Strict-Transport-Security",
    )!;
    expect(hsts.value).not.toContain("preload");
  });
});

/**
 * `upgrade-insecure-requests` on a page served over plain HTTP rewrites every
 * script, style and API call to `https://`. On a domain with no certificate all
 * of them fail, and the page renders blank and can never sign anyone in.
 */
describe("contentSecurityPolicy — upgrade-insecure-requests", () => {
  const original = process.env.NODE_ENV;
  const setNodeEnv = (value: string | undefined) => {
    (process.env as Record<string, string | undefined>).NODE_ENV = value;
  };

  it("is sent in production when the page was served over HTTPS", () => {
    setNodeEnv("production");
    try {
      expect(contentSecurityPolicy("n", { https: true })).toContain("upgrade-insecure-requests");
      // Callers that do not know keep the stricter default.
      expect(contentSecurityPolicy("n")).toContain("upgrade-insecure-requests");
    } finally {
      setNodeEnv(original);
    }
  });

  it("is not sent in production when the page was served over plain HTTP", () => {
    setNodeEnv("production");
    try {
      expect(contentSecurityPolicy("n", { https: false })).not.toContain("upgrade-insecure-requests");
    } finally {
      setNodeEnv(original);
    }
  });
});
