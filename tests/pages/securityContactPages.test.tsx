import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import { render } from "@testing-library/react";
import type { ReactNode } from "react";

import en from "~/i18n/messages/en.json";

/**
 * Security and Contact replaced one-sentence stubs. The Security page states
 * numbers the code enforces, so each is checked against the module that
 * enforces it; Contact names only what the environment provides. Careers and
 * Terms could not be written truthfully and are gone, links included.
 */

type Messages = Record<string, unknown>;
const lookup = (key: string): unknown =>
  key.split(".").reduce<unknown>((node, part) => {
    if (node && typeof node === "object") return (node as Messages)[part];
    return undefined;
  }, en as Messages);

function fill(raw: string, values?: Record<string, unknown>) {
  return raw.replace(/\{(\w+)\}/g, (_, name: string) => {
    const v = values?.[name];
    return typeof v === "string" || typeof v === "number"
      ? String(v)
      : `{${name}}`;
  });
}

vi.mock("next-intl/server", async () => {
  const { createElement, Fragment } = await import("react");
  return {
    getTranslations: async (namespace: string) => {
      const get = (key: string) => {
        const raw = lookup(`${namespace}.${key}`);
        if (typeof raw !== "string")
          throw new Error(`missing message ${namespace}.${key}`);
        return raw;
      };
      const t = (key: string, values?: Record<string, unknown>) =>
        fill(get(key), values);
      t.rich = (key: string, values: Record<string, unknown>) => {
        const text = fill(get(key), values);
        const parts = text.split(/<link>(.*?)<\/link>/);
        const link = values.link as (chunks: ReactNode) => ReactNode;
        return createElement(
          Fragment,
          null,
          ...parts.map((part, i) => (i % 2 === 1 ? link(part) : part)),
        );
      };
      return t;
    },
  };
});

vi.mock("~/components/marketing/MarketingShell", () => ({
  MarketingShell: ({ children }: { children: ReactNode }) => (
    <main>{children}</main>
  ),
  MarketingSection: ({ id, children }: { id: string; children: ReactNode }) => (
    <section id={id}>{children}</section>
  ),
}));

const root = path.resolve(__dirname, "../..");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the numbers on the Security page", () => {
  it("match the modules that enforce them", async () => {
    const c = await import("~/content/security");
    const limiter = read("src/server/security/authRateLimit.ts");
    const encryption = read("src/server/security/encryption.ts");

    expect(limiter).toMatch(
      new RegExp(`const MAX_AUTH_ATTEMPTS = ${c.SIGN_IN_ATTEMPTS};`),
    );
    expect(limiter).toMatch(
      new RegExp(
        `const AUTH_WINDOW_MS = ${c.SIGN_IN_WINDOW_MINUTES} \\* 60 \\* 1000;`,
      ),
    );
    expect(encryption).toMatch(
      new RegExp(
        `const PBKDF2_ITERATIONS_V2 = ${c.NOTE_KEY_ITERATIONS.toLocaleString("en").replace(/,/g, "_")};`,
      ),
    );
    expect(encryption).toContain('const ALGORITHM = "aes-256-gcm";');
    expect(encryption).toContain('"sha512"');
  });

  it("matches what the code says about passwords and framing", () => {
    expect(read("src/server/api/routers/auth.ts")).toContain(
      "type: argon2.argon2id",
    );
    expect(read("src/server/api/routers/settings.ts")).toContain(
      "type: argon2.argon2id",
    );
    expect(read("src/server/http/securityHeaders.ts")).toContain(
      '{ key: "X-Frame-Options", value: "DENY" }',
    );
  });
});

async function renderPage(file: "security" | "contact") {
  vi.resetModules();
  const mod = (await import(`~/app/(marketing)/${file}/page`)) as {
    default: () => Promise<React.ReactElement>;
  };
  return render(await mod.default());
}

describe("Security page", () => {
  it("states the limits from the code", async () => {
    const { container } = await renderPage("security");
    expect(container.querySelector("#sign-in")?.textContent).toContain(
      "limited to 5 per 15 minutes",
    );
    expect(container.querySelector("#notes")?.textContent).toContain(
      "210\u00a0000 iterations",
    );
    expect(container.querySelector("#sessions")?.textContent).toContain(
      "up to 30 days",
    );
  });

  it("links the reporting address from the environment, or says there is none", async () => {
    vi.stubEnv("NEXT_PUBLIC_AUTHOR_EMAIL", "author@example.org");
    let page = await renderPage("security");
    expect(
      page.container.querySelector(
        '#report a[href="mailto:author@example.org"]',
      ),
    ).not.toBeNull();
    page.unmount();

    vi.stubEnv("NEXT_PUBLIC_AUTHOR_EMAIL", "");
    page = await renderPage("security");
    expect(page.container.querySelector("#report")?.textContent).toBe(
      en.securityPage.reportUnset,
    );
  });
});

describe("Contact page", () => {
  it("shows the address and the repository from the environment", async () => {
    vi.stubEnv("NEXT_PUBLIC_AUTHOR_EMAIL", "author@example.org");
    vi.stubEnv(
      "NEXT_PUBLIC_AUTHOR_REPOSITORY",
      "https://github.com/example/kairos",
    );
    const { container } = await renderPage("contact");
    expect(
      container.querySelector('a[href="mailto:author@example.org"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('a[href="https://github.com/example/kairos"]'),
    ).not.toBeNull();
    expect(container.querySelector('a[href="/privacy"]')).not.toBeNull();
  });

  it("says no address is named when there is none, and shows no repository", async () => {
    vi.stubEnv("NEXT_PUBLIC_AUTHOR_EMAIL", "");
    vi.stubEnv("NEXT_PUBLIC_AUTHOR_REPOSITORY", "");
    const { container } = await renderPage("contact");
    expect(container.textContent).toContain(en.contactPage.emailUnset);
    expect(container.querySelector('a[href^="mailto:"]')).toBeNull();
    expect(container.querySelector("#repository")).toBeNull();
  });
});

describe("pages that could not be written truthfully", () => {
  it("are gone, and nothing links to them", () => {
    for (const route of ["careers", "terms"]) {
      expect(
        fs.existsSync(path.join(root, `src/app/(marketing)/${route}/page.tsx`)),
      ).toBe(false);
    }
    for (const file of [
      "src/components/homepage/SiteFooter.tsx",
      "src/components/auth/SignInModal.tsx",
    ]) {
      const source = read(file);
      expect(source, file).not.toContain('"/careers"');
      expect(source, file).not.toContain('"/terms"');
    }
  });

  it("leaves no footer link without a page behind it", () => {
    const footer = read("src/components/homepage/SiteFooter.tsx");
    const routes = [...footer.matchAll(/href: "(\/[a-z-]+)"/g)].map(
      (m) => m[1]!,
    );
    expect(routes.length).toBeGreaterThan(0);
    for (const route of routes) {
      const exists = ["(marketing)", "(auth)", ""].some((group) =>
        fs.existsSync(path.join(root, "src/app", group, route, "page.tsx")),
      );
      expect(exists, route).toBe(true);
    }
  });
});
