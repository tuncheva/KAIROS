import { describe, it, expect } from "vitest";

import { resolveAuthUrl } from "~/server/auth/publicOrigin";

/**
 * Auth.js builds the Google `redirect_uri` from this origin. Taken from the
 * request behind a reverse proxy, it came out as `http://<domain>` or
 * `http://localhost:3000`, and Google refused the sign-in.
 */
describe("resolveAuthUrl", () => {
  it("keeps an explicit AUTH_URL", () => {
    expect(
      resolveAuthUrl({
        NODE_ENV: "production",
        AUTH_URL: "https://auth.example.com",
        NEXT_PUBLIC_APP_URL: "https://app.example.com",
      }),
    ).toBe("https://auth.example.com");
  });

  it("honours the legacy NEXTAUTH_URL", () => {
    expect(
      resolveAuthUrl({ NODE_ENV: "production", NEXTAUTH_URL: "https://legacy.example.com" }),
    ).toBe("https://legacy.example.com");
  });

  it("defaults to the origin of NEXT_PUBLIC_APP_URL in production", () => {
    expect(
      resolveAuthUrl({ NODE_ENV: "production", NEXT_PUBLIC_APP_URL: "https://kairos.example.com/" }),
    ).toBe("https://kairos.example.com");
  });

  it("leaves development to per-request detection", () => {
    expect(
      resolveAuthUrl({ NODE_ENV: "development", NEXT_PUBLIC_APP_URL: "http://localhost:3000" }),
    ).toBeUndefined();
  });

  it("ignores an unparseable app URL rather than throwing at boot", () => {
    expect(resolveAuthUrl({ NODE_ENV: "production", NEXT_PUBLIC_APP_URL: "not a url" })).toBeUndefined();
  });
});
