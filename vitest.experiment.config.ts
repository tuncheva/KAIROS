import { defineConfig } from "vitest/config";
import path from "path";

/**
 * The MAS-vs-single-agent experiment (`pnpm eval:experiment`): one model per
 * process, against a scratch schema like the integration suite. Never part of
 * `pnpm test` or `pnpm eval:live` — the entry is `experiment.run.ts`, which
 * neither of their globs matches. See docs/diploma/evals/experiment/README.md.
 */
export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["./tests/agents/experiment/experiment.run.ts"],
    setupFiles: ["./tests/integration/setup.ts"],
    // A full repetition of a live run spends most of its time waiting on quota.
    testTimeout: 6 * 3600_000,
    hookTimeout: 600_000,
    fileParallelism: false,
    server: {
      deps: {
        inline: ["next-auth", "@auth/core", "@auth/drizzle-adapter"],
      },
    },
  },
  resolve: {
    alias: {
      "~": path.resolve(__dirname, "./src"),
      "server-only": path.resolve(__dirname, "./tests/stubs/server-only.ts"),
    },
  },
});
