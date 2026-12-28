import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { isPlaceholderKey, resolveLlmConfig } from "~/server/llm/core/providers";

/**
 * The resolver is what makes one `.env` serve two machines, so the cases that
 * matter are the precedence ones: a preset supplying everything, an override
 * beating it, and the pass-through that keeps a machine with no `LLM_PROVIDER`
 * behaving exactly as it did before presets existed.
 */
describe("resolveLlmConfig", () => {
  it("fills base URL, model chain and key from the named preset", () => {
    const config = resolveLlmConfig({
      LLM_PROVIDER: "gemini",
      LLM_API_KEY_GEMINI: "gemini-key",
    });

    expect(config.provider).toBe("gemini");
    expect(config.baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta/openai");
    expect(config.models).toEqual(["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]);
    expect(config.fastModel).toBe("gemini-3.1-flash-lite");
    expect(config.apiKey).toBe("gemini-key");
  });

  it("prefers the provider's own key over the shared one", () => {
    const config = resolveLlmConfig({
      LLM_PROVIDER: "velocity",
      LLM_API_KEY: "sk-shared",
      LLM_API_KEY_VELOCITY: "sk-velocity",
      LLM_API_KEY_GEMINI: "gemini-other-machine",
    });

    expect(config.apiKey).toBe("sk-velocity");
    expect(config.baseUrl).toBe("https://chat.velocity.online/api/v1");
  });

  it("falls back to the shared key when the provider has none", () => {
    const config = resolveLlmConfig({
      LLM_PROVIDER: "gemini",
      LLM_API_KEY: "sk-shared",
    });

    expect(config.apiKey).toBe("sk-shared");
  });

  it("is case-insensitive about the provider name", () => {
    expect(resolveLlmConfig({ LLM_PROVIDER: "Gemini" }).provider).toBe("gemini");
  });

  it("lets explicit variables override the preset", () => {
    const config = resolveLlmConfig({
      LLM_PROVIDER: "gemini",
      LLM_BASE_URL: "https://llm.test/api/v1/",
      LLM_MODEL: "some-other-model",
      LLM_API_KEY_GEMINI: "gemini-key",
    });

    expect(config.baseUrl).toBe("https://llm.test/api/v1");
    // The preset's fallback goes with it: it was never tested against this model.
    expect(config.models).toEqual(["some-other-model"]);
  });

  it("keeps an explicit fallback alongside an explicit primary", () => {
    const config = resolveLlmConfig({
      LLM_PROVIDER: "gemini",
      LLM_MODEL: "primary",
      LLM_FALLBACK_MODEL: "secondary",
    });

    expect(config.models).toEqual(["primary", "secondary"]);
  });

  it("passes raw variables straight through with no provider set", () => {
    const config = resolveLlmConfig({
      LLM_BASE_URL: "https://llm.test/api/v1",
      LLM_API_KEY: "sk-test",
      LLM_MODEL: "primary-model",
      LLM_FALLBACK_MODEL: "fallback-model",
      LLM_MODEL_FAST: "fast-model",
    });

    expect(config.provider).toBeNull();
    expect(config.models).toEqual(["primary-model", "fallback-model"]);
    expect(config.fastModel).toBe("fast-model");
  });

  it("treats a blank value as unset rather than as a value", () => {
    // A left-over `LLM_API_KEY_SCALEWAY=` line should not shadow the shared key
    // with an empty string, and a blank override should not name a model "".
    const config = resolveLlmConfig({
      LLM_PROVIDER: "scaleway",
      LLM_MODEL: "  ",
      LLM_FALLBACK_MODEL: "",
      LLM_API_KEY_SCALEWAY: "  ",
      LLM_API_KEY: "sk-shared",
    });

    expect(config.models).toEqual(["gpt-oss-120b"]);
    expect(config.apiKey).toBe("sk-shared");
  });

  it("resolves to nothing when neither a preset nor the variables are set", () => {
    const config = resolveLlmConfig({});

    expect(config.baseUrl).toBe("");
    expect(config.models).toEqual([]);
  });

  it("throws on an unknown provider rather than silently serving nothing", () => {
    expect(() => resolveLlmConfig({ LLM_PROVIDER: "openai" })).toThrow(
      /not a known provider/,
    );
  });

  it("carries the preset's fallback when the primary is not overridden", () => {
    expect(resolveLlmConfig({ LLM_PROVIDER: "gemini" }).models).toEqual([
      "gemini-3.5-flash-lite",
      "gemini-3.1-flash-lite",
    ]);
  });

  /**
   * ADR-0015: the NIM trial terms forbid personal data and permit training on
   * inputs, and every prompt carries workspace data. A `.env` still naming it
   * runs with the AI off, and the log says why.
   */
  it("refuses the removed NVIDIA preset, saying why", () => {
    for (const source of [
      { LLM_PROVIDER: "nvidia", LLM_API_KEY: "nvapi-real-looking" },
      { LLM_PROVIDER: "gemini", LLM_API_KEY_GEMINI: "k", LLM_BACKUP_PROVIDER: "nvidia" },
    ]) {
      expect(() => resolveLlmConfig(source)).toThrow(/removed \(ADR-0015\)/);
    }
  });

  it("does not take a property of every object for a preset", () => {
    expect(() => resolveLlmConfig({ LLM_PROVIDER: "constructor" })).toThrow(
      /not a known provider/,
    );
  });
});

describe("resolveLlmConfig — backup provider", () => {
  it("is off unless it has a base URL, a key and a model", () => {
    expect(resolveLlmConfig({ LLM_BACKUP_PROVIDER: "gemini" }).backup).toBeNull();
  });

  it("fills the backup lane from its preset and its own key", () => {
    const { backup } = resolveLlmConfig({
      LLM_PROVIDER: "gemini",
      LLM_API_KEY_GEMINI: "gemini-key",
      LLM_BACKUP_PROVIDER: "scaleway",
      LLM_API_KEY_SCALEWAY: "scw-key",
    });

    expect(backup).toEqual({
      provider: "scaleway",
      baseUrl: "https://api.scaleway.ai/v1",
      apiKey: "scw-key",
      models: ["gpt-oss-120b"],
      fastModel: "gpt-oss-120b",
    });
  });

  it("is off with only the primary configured, as .env.example ships it", () => {
    expect(
      resolveLlmConfig({ LLM_PROVIDER: "gemini", LLM_API_KEY_GEMINI: "gemini-key" }).backup,
    ).toBeNull();
  });

  it("never borrows the primary's shared key", () => {
    // Sending one host's key to another leaks it for a guaranteed 401.
    const config = resolveLlmConfig({
      LLM_API_KEY: "sk-primary",
      LLM_BACKUP_PROVIDER: "gemini",
    });

    expect(config.backup).toBeNull();
  });

  it("works from raw variables with no preset", () => {
    const { backup } = resolveLlmConfig({
      LLM_BACKUP_BASE_URL: "https://backup.test/v1/",
      LLM_BACKUP_API_KEY: "sk-backup",
      LLM_BACKUP_MODEL: "backup-model",
    });

    expect(backup).toMatchObject({
      provider: null,
      baseUrl: "https://backup.test/v1",
      models: ["backup-model"],
    });
  });

  it("throws on an unknown backup provider", () => {
    expect(() => resolveLlmConfig({ LLM_BACKUP_PROVIDER: "openai" })).toThrow(
      /LLM_BACKUP_PROVIDER="openai" is not a known provider/,
    );
  });
});

/**
 * A copied example key used to count as configured: every call went out with
 * `nvapi-your-key-here`, came back 401 and read as "temporarily unavailable",
 * and the embedding sweep repeated it every five minutes.
 */
describe("resolveLlmConfig — example keys", () => {
  it.each([
    "nvapi-your-key-here",
    "sk-your-key-here",
    "your-api-key",
    "YOUR_API_KEY",
    "<your key>",
    "changeme",
  ])("treats %s as no key", (key) => {
    expect(isPlaceholderKey(key)).toBe(true);
    expect(
      resolveLlmConfig({ LLM_PROVIDER: "gemini", LLM_API_KEY_GEMINI: key }).apiKey,
    ).toBe("");
    expect(
      resolveLlmConfig({
        LLM_BASE_URL: "https://llm.test/v1",
        LLM_API_KEY: key,
        LLM_MODEL: "m",
      }).apiKey,
    ).toBe("");
  });

  it("falls through an example provider key to a real shared one", () => {
    const config = resolveLlmConfig({
      LLM_PROVIDER: "gemini",
      LLM_API_KEY_GEMINI: "your-gemini-key-here",
      LLM_API_KEY: "real-shared-key",
    });

    expect(config.apiKey).toBe("real-shared-key");
  });

  it("keeps the backup off when its key is an example", () => {
    const config = resolveLlmConfig({
      LLM_BACKUP_PROVIDER: "gemini",
      LLM_API_KEY_GEMINI: "your-key-here",
    });

    expect(config.backup).toBeNull();
  });

  it("accepts keys that only look like keys", () => {
    for (const key of [
      "nvapi-key",
      "sk-proj-abc123",
      "AIzaSyD4Tq0wQx7Lm2Np9Rs3Tu5Vw8Yz1Ab6Cd",
    ]) {
      expect(isPlaceholderKey(key)).toBe(false);
    }
  });

  it("recognises every example key .env.example ships", () => {
    const example = readFileSync(
      path.resolve(__dirname, "../../.env.example"),
      "utf8",
    );
    const keys = [...example.matchAll(/^#?\s*(LLM_[A-Z_]*API_KEY[A-Z_]*)=(.*)$/gm)]
      .map((m) => m[2]!.trim())
      .filter((v) => v.length > 0);

    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) expect(isPlaceholderKey(key)).toBe(true);
  });
});
