import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";
import { renderToStaticMarkup } from "react-dom/server";

import { aiSetupFromEnv } from "~/content/aiSetup";
import { authorFromEnv } from "~/content/author";
import {
  SESSION_MAX_AGE_DAYS,
  buildPrivacyPolicy,
  type PrivacyFacts,
} from "~/content/legal/privacy";
import { FREE_ENTITLEMENTS } from "~/lib/entitlements";

/**
 * The privacy policy has to say what the code does. These tests pin the claims
 * that depend on configuration (contact, model providers) and the ones that
 * were false: a single provider written into the prose, server-side sessions,
 * no history limit, uploaded files deleted with the account.
 */

const srcDir = path.resolve(__dirname, "../../src");
const readSrc = (relative: string) => fs.readFileSync(path.join(srcDir, relative), "utf8");

const GEMINI_ENV = {
  LLM_PROVIDER: "gemini",
  LLM_API_KEY_GEMINI: "test-key",
  LLM_EMBEDDING_MODEL: "gemini-embedding-2",
};

function facts(overrides: Partial<PrivacyFacts> = {}): PrivacyFacts {
  return {
    contactEmail: "privacy@example.org",
    ai: aiSetupFromEnv(GEMINI_ENV),
    freeHistoryDays: FREE_ENTITLEMENTS.historyDays,
    ...overrides,
  };
}

/** The whole policy as plain text, plus its HTML for link checks. */
function render(f: PrivacyFacts) {
  const policy = buildPrivacyPolicy(f);
  const html = renderToStaticMarkup(
    <>
      {policy.intro}
      {policy.sections.map((s) => (
        <section key={s.id} id={s.id}>
          {s.body}
        </section>
      ))}
    </>,
  );
  const text = html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
  const section = (id: string) => {
    const s = policy.sections.find((x) => x.id === id);
    if (!s) throw new Error(`no section ${id}`);
    return renderToStaticMarkup(<>{s.body}</>)
      .replace(/<[^>]+>/g, " ")
      .replace(/&#x27;|&apos;/g, "'")
      .replace(/\s+/g, " ");
  };
  return { html, text, section };
}

describe("privacy policy — model providers", () => {
  it("names the provider this installation is configured with", () => {
    const { section } = render(facts());
    const ai = section("ai-features");
    expect(ai).toContain("Google (Gemini API)");
    expect(ai).not.toContain("NVIDIA");
    // The embeddings go to the same host and the policy says so.
    expect(ai).toMatch(/text is sent to Google \(Gemini API\) to compute them/);
    expect(section("processors")).toMatch(/Google \(Gemini API\) — language-model inference and embeddings/);
    expect(section("transfers")).toContain("Google for model inference");
  });

  it("no longer claims that no provider may train on the content", () => {
    const { text } = render(facts());
    expect(text).not.toContain("we do not grant any provider permission to train");
    expect(text).toContain("Kairos does not use your content to train models itself");
  });

  it("names the backup provider, and keeps an EU-only one out of the transfers", () => {
    const ai = aiSetupFromEnv({
      ...GEMINI_ENV,
      LLM_BACKUP_BASE_URL: "https://api.scaleway.ai/v1",
      LLM_BACKUP_API_KEY: "backup-key",
      LLM_BACKUP_MODEL: "gpt-oss-120b",
    });
    const { section } = render(facts({ ai }));
    expect(section("ai-features")).toMatch(/only when it cannot answer, to Scaleway \(Generative APIs\)/);
    expect(section("processors")).toContain("Scaleway (Generative APIs)");
    expect(section("transfers")).not.toContain("Scaleway");
  });

  it("names an unknown endpoint by its host instead of guessing the company", () => {
    const ai = aiSetupFromEnv({
      LLM_BASE_URL: "https://llm.internal.example/v1",
      LLM_API_KEY: "k",
      LLM_MODEL: "some-model",
    });
    expect(ai.chat?.processor.name).toBe("llm.internal.example");
    expect(render(facts({ ai })).section("ai-features")).toContain("llm.internal.example");
  });

  it("says nothing is sent when no provider is configured", () => {
    const { section } = render(facts({ ai: aiSetupFromEnv({}) }));
    expect(section("ai-features")).toContain("no language-model provider configured");
    expect(section("processors")).not.toContain("language-model inference");
  });

  it("does not throw on an unknown preset name, and says the provider could not be determined", () => {
    const ai = aiSetupFromEnv({ LLM_PROVIDER: "no-such-provider" });
    expect(ai.unreadable).toBe(true);
    expect(render(facts({ ai })).section("ai-features")).toContain("misconfigured");
  });
});

describe("privacy policy — contact", () => {
  it("links the configured address", () => {
    const { html } = render(facts({ contactEmail: "privacy@example.org" }));
    expect(html).toContain('href="mailto:privacy@example.org"');
  });

  it("falls back to neutral words without an address", () => {
    const { html, text } = render(facts({ contactEmail: null }));
    expect(html).not.toContain("mailto:");
    expect(text).toContain("write to the person who runs this installation of Kairos");
  });

  it("reads the address from NEXT_PUBLIC_AUTHOR_EMAIL and ignores a malformed one", () => {
    expect(authorFromEnv({ NEXT_PUBLIC_AUTHOR_EMAIL: " me@example.org " }).email).toBe("me@example.org");
    expect(authorFromEnv({ NEXT_PUBLIC_AUTHOR_EMAIL: "not an address" }).email).toBeNull();
    expect(authorFromEnv({}).email).toBeNull();
  });

  it("keeps personal mailboxes out of the content, components, pages and messages", () => {
    // Placeholders in forms and examples use reserved or generic domains. A real
    // mailbox (the privacy contact used to be one) belongs in the environment.
    const allowed =
      /(@example\.(com|org|net)|\.example$|\.test$|\.invalid$|\.local$|@(company|email|empresa|entreprise)\.com$|@firma\.de$|@resend\.dev$)/i;
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(tsx?|json)$/.test(entry.name)) {
          const body = fs.readFileSync(full, "utf8");
          for (const match of body.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) {
            if (!allowed.test(match[0])) offenders.push(`${path.relative(srcDir, full)}: ${match[0]}`);
          }
        }
      }
    };
    for (const dir of ["content", "components", "app", "i18n/messages"]) walk(path.join(srcDir, dir));
    expect(offenders).toEqual([]);
  });
});

describe("privacy policy — what the code does", () => {
  it("states the Free plan's history window from the entitlements", () => {
    const { section } = render(facts());
    const retention = section("retention");
    expect(retention).toContain(`older than ${FREE_ENTITLEMENTS.historyDays} days are deleted`);
    expect(retention).not.toContain("no such limit applies to any account today");
  });

  it("describes JWT sessions, with the lifetime the auth config sets", () => {
    const config = readSrc("server/auth/config.ts");
    const sessionBlock = /session:\s*\{([\s\S]*?)\}/.exec(config)?.[1] ?? "";
    expect(sessionBlock).toContain('strategy: "jwt"');
    expect(sessionBlock).toContain("maxAge: SESSION_MAX_AGE_SECONDS");
    const days = /SESSION_MAX_AGE_SECONDS = (\d+) \* 24 \* 60 \* 60/.exec(config)?.[1];
    expect(Number(days)).toBe(SESSION_MAX_AGE_DAYS);

    const signingIn = render(facts()).section("signing-in");
    expect(signingIn).toContain("JSON Web Token");
    expect(signingIn).toContain("Kairos keeps no list of sessions on its server");
    expect(signingIn).toContain(`up to ${SESSION_MAX_AGE_DAYS} days`);
    expect(signingIn).not.toContain("stored server-side");
    expect(signingIn).toContain("Resetting your password ends every session");
  });

  it("says uploaded files outlive the account exactly while the deletion leaves them", () => {
    const settings = readSrc("server/api/routers/settings.ts");
    const deletion = settings.slice(settings.indexOf("deleteAllData:"));
    const deletesFiles = deletion.includes('deleteFiles') || deletion.includes('deleteUserFiles(');

    const retention = render(facts()).section("retention");
    // When account deletion starts removing the files from UploadThing, this
    // fails until the policy stops saying they stay.
    expect(retention.includes("files themselves are not yet removed")).toBe(!deletesFiles);
    expect(retention.includes("are deleted from our file storage provider")).toBe(deletesFiles);
  });

  it("lists the cookies without claiming there are only three", () => {
    const cookies = render(facts()).section("cookies");
    expect(cookies).not.toContain("three cookies");
    expect(cookies).toContain("kairos.accounts");
    expect(cookies).toContain("NEXT_LOCALE");
  });

  it("names Stripe among the processors, since paid plans go through it", () => {
    expect(render(facts()).section("processors")).toContain("Stripe");
  });
});
