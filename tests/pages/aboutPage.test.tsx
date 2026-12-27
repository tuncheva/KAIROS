import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import { render } from "@testing-library/react";

import en from "~/i18n/messages/en.json";
import bg from "~/i18n/messages/bg.json";

/**
 * The About page carries what the assignment asks of the application: the
 * author and the sources used. These tests keep the source list tied to what
 * is installed, and the author tied to the environment, never to the code.
 */

type Messages = Record<string, unknown>;

function lookup(messages: Messages, key: string): unknown {
  return key.split(".").reduce<unknown>((node, part) => {
    if (node && typeof node === "object") return (node as Messages)[part];
    return undefined;
  }, messages);
}

/** A minimal stand-in for next-intl's server `getTranslations` over en.json. */
vi.mock("next-intl/server", () => ({
  getTranslations:
    async (namespace: string) =>
    (key: string, values?: Record<string, string | number>) => {
      const raw = lookup(en as Messages, `${namespace}.${key}`);
      if (typeof raw !== "string")
        throw new Error(`missing message ${namespace}.${key}`);
      return raw.replace(/\{(\w+)\}/g, (_, name: string) =>
        String(values?.[name] ?? `{${name}}`),
      );
    },
}));

/**
 * MarketingShell is an async server component, which the DOM renderer cannot
 * await; the page's own content is what is under test, so the frame is plain.
 */
vi.mock("~/components/marketing/MarketingShell", () => ({
  MarketingShell: ({
    title,
    children,
  }: {
    title: string;
    children: React.ReactNode;
  }) => (
    <main>
      <h1>{title}</h1>
      {children}
    </main>
  ),
  MarketingSection: ({
    id,
    title,
    children,
  }: {
    id: string;
    title: string;
    children: React.ReactNode;
  }) => (
    <section id={id}>
      <h2>{title}</h2>
      {children}
    </section>
  ),
}));

const root = path.resolve(__dirname, "../..");

function installedLicense(pkg: string): unknown {
  const manifest = JSON.parse(
    fs.readFileSync(
      path.join(root, "node_modules", pkg, "package.json"),
      "utf8",
    ),
  ) as { license?: unknown };
  return manifest.license;
}

const AUTHOR_VARS = [
  "NEXT_PUBLIC_AUTHOR_NAME",
  "NEXT_PUBLIC_AUTHOR_EMAIL",
  "NEXT_PUBLIC_AUTHOR_SCHOOL",
  "NEXT_PUBLIC_AUTHOR_SUPERVISOR",
  "NEXT_PUBLIC_AUTHOR_REPOSITORY",
] as const;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the component list", () => {
  it("names every production dependency, and nothing that is not one", async () => {
    const { COMPONENTS } = await import("~/content/sources");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(root, "package.json"), "utf8"),
    ) as {
      dependencies: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    const deps = new Set([
      ...Object.keys(manifest.dependencies),
      ...Object.keys(manifest.optionalDependencies ?? {}),
    ]);
    const listed = new Set(COMPONENTS.flatMap((c) => c.packages));

    expect([...deps].filter((d) => !listed.has(d))).toEqual([]);
    expect([...listed].filter((p) => !deps.has(p))).toEqual([]);
  });

  it("states each license as the installed package does", async () => {
    const { COMPONENTS } = await import("~/content/sources");
    for (const component of COMPONENTS) {
      for (const pkg of component.packages) {
        expect({ pkg, license: installedLicense(pkg) }).toEqual({
          pkg,
          license: component.license,
        });
      }
    }
  });

  it("has a description in Bulgarian and English for every entry", async () => {
    const { ASSETS, COMPONENTS, LITERATURE } = await import(
      "~/content/sources"
    );
    const keys = [
      ...COMPONENTS.map((c) => `aboutPage.components.${c.id}`),
      ...ASSETS.map((a) => `aboutPage.assets.${a.id}`),
      ...LITERATURE.map((l) => `aboutPage.literature.${l.id}`),
    ];
    for (const key of keys) {
      expect(typeof lookup(en as Messages, key), key).toBe("string");
      expect(typeof lookup(bg as Messages, key), key).toBe("string");
    }
  });
});

describe("the repository link", () => {
  it("accepts only an https URL", async () => {
    const { repositoryUrlFrom } = await import("~/content/author");
    expect(repositoryUrlFrom("https://github.com/example/kairos")).toBe(
      "https://github.com/example/kairos",
    );
    expect(repositoryUrlFrom("  ")).toBeNull();
    expect(repositoryUrlFrom(undefined)).toBeNull();
    expect(repositoryUrlFrom("javascript:alert(1)")).toBeNull();
    expect(repositoryUrlFrom("github.com/example/kairos")).toBeNull();
  });
});

async function renderAbout() {
  vi.resetModules();
  const { default: AboutPage } = await import("~/app/(marketing)/about/page");
  return render(await AboutPage());
}

describe("About page", () => {
  it("shows the author from the environment", async () => {
    vi.stubEnv("NEXT_PUBLIC_AUTHOR_NAME", "Ada Example");
    vi.stubEnv("NEXT_PUBLIC_AUTHOR_EMAIL", "ada@example.org");
    vi.stubEnv("NEXT_PUBLIC_AUTHOR_SCHOOL", "Example School");
    vi.stubEnv("NEXT_PUBLIC_AUTHOR_SUPERVISOR", "Grace Example");
    vi.stubEnv(
      "NEXT_PUBLIC_AUTHOR_REPOSITORY",
      "https://github.com/example/kairos",
    );

    const { container } = await renderAbout();
    const author = container.querySelector("#author");

    expect(author?.textContent).toContain("Ada Example");
    expect(author?.textContent).toContain("Example School");
    expect(author?.textContent).toContain("Grace Example");
    expect(
      author?.querySelector('a[href="mailto:ada@example.org"]'),
    ).not.toBeNull();
    expect(
      author?.querySelector('a[href="https://github.com/example/kairos"]'),
    ).not.toBeNull();
    expect(author?.textContent).not.toContain(en.aboutPage.authorUnset);
  });

  it("says no author is named when the environment names none", async () => {
    for (const name of AUTHOR_VARS) vi.stubEnv(name, "");

    const { container } = await renderAbout();
    const author = container.querySelector("#author");

    expect(author?.textContent).toContain(en.aboutPage.authorUnset);
    expect(author?.querySelector('a[href^="mailto:"]')).toBeNull();
  });

  it("lists the components, the literature and links to the evaluation", async () => {
    const { COMPONENTS, LITERATURE } = await import("~/content/sources");
    const { container } = await renderAbout();

    expect(container.querySelectorAll("#components tbody tr")).toHaveLength(
      COMPONENTS.length,
    );
    expect(container.querySelectorAll("#literature li")).toHaveLength(
      LITERATURE.length,
    );
    expect(
      container.querySelector('a[href="/about/evaluation"]'),
    ).not.toBeNull();
  });

  it("counts the agents from the registry", async () => {
    const { AGENTS } = await import("~/server/llm/agents/registry");
    const conversational = AGENTS.filter(
      (a) => a.kind === "conversational",
    ).length;
    const scheduled = AGENTS.filter((a) => a.kind === "scheduled").length;
    const { container } = await renderAbout();

    const text = container.querySelector("#ai")?.textContent ?? "";
    expect(text).toContain(`${conversational} conversational`);
    expect(text).toContain(`${scheduled} scheduled`);
    const { UNDO_WINDOW_MS } = await import("~/server/llm/undo");
    expect(text).toContain(`undone for ${UNDO_WINDOW_MS / 60_000} minutes`);
    // Undo is an entitlement of the paid plans only.
    const { FREE_ENTITLEMENTS } = await import("~/lib/entitlements");
    expect(FREE_ENTITLEMENTS.undoApply).toBe(false);
    expect(text).toContain("On the Pro and Team plans");
  });

  it("writes no personal data of the author into the sources", () => {
    // The repository is public; the author's details come from the
    // environment of the deployment, never from the code.
    for (const file of [
      "src/content/author.ts",
      "src/app/(marketing)/about/page.tsx",
    ]) {
      const source = fs.readFileSync(path.join(root, file), "utf8");
      expect(source, file).not.toMatch(
        /[A-Za-z0-9._%+-]+@(gmail|abv|yahoo|outlook)\./i,
      );
    }
  });
});
