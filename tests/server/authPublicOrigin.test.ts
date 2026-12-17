import { describe, it, expect } from "vitest";

import { isLoopback, resolveAuthUrl } from "~/server/auth/publicOrigin";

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

  /* The reported bug: a development .env copied into the hosting dashboard
     sent Google sign-in on the real domain back to localhost. */
  it("never pins production to a localhost NEXT_PUBLIC_APP_URL", () => {
    expect(
      resolveAuthUrl({ NODE_ENV: "production", NEXT_PUBLIC_APP_URL: "http://localhost:3000" }),
    ).toBeUndefined();
  });

  it("ignores a localhost AUTH_URL or NEXTAUTH_URL in production", () => {
    expect(resolveAuthUrl({ NODE_ENV: "production", AUTH_URL: "http://localhost:3000" })).toBeUndefined();
    expect(resolveAuthUrl({ NODE_ENV: "production", NEXTAUTH_URL: "http://127.0.0.1:3000" })).toBeUndefined();
  });

  it("keeps a localhost AUTH_URL in development", () => {
    expect(resolveAuthUrl({ NODE_ENV: "development", AUTH_URL: "http://localhost:3000" })).toBe(
      "http://localhost:3000",
    );
  });

  it("leaves Vercel to per-request detection, so previews keep their own host", () => {
    expect(
      resolveAuthUrl({
        NODE_ENV: "production",
        VERCEL: "1",
        NEXT_PUBLIC_APP_URL: "https://kairos.example.com",
      }),
    ).toBeUndefined();
  });

  it("still honours an explicit public AUTH_URL on Vercel", () => {
    expect(
      resolveAuthUrl({ NODE_ENV: "production", VERCEL: "1", AUTH_URL: "https://kairos.example.com" }),
    ).toBe("https://kairos.example.com");
  });
});

describe("isLoopback", () => {
  it.each(["http://localhost:3000", "http://app.localhost", "http://127.0.0.1:3000", "http://[::1]:3000"])(
    "%s is loopback",
    (url) => expect(isLoopback(url)).toBe(true),
  );
  it.each(["https://kairos.example.com", "not a url"])("%s is not", (url) =>
    expect(isLoopback(url)).toBe(false),
  );
});
