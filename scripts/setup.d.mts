/**
 * Types for scripts/setup.mjs, which stays plain JavaScript so it can run before
 * `pnpm install` and on any Node version long enough to say that it is too old.
 * Used by tests/scripts/setup.test.ts.
 */

export const ROOT: string;
export const DEFAULT_PROVIDER: string;

export class SetupError extends Error {}

export interface SetupFlags {
  yes: boolean;
  check: boolean;
  envOnly: boolean;
  resetDemo: boolean;
  noSeed: boolean;
  allowRemote: boolean;
  help: boolean;
  db: "auto" | "docker" | "local";
  dbPort: number | undefined;
}
export function parseFlags(argv: string[]): SetupFlags;

export interface EnvFile {
  lines: string[];
  values: Map<string, string>;
  eol: "\n" | "\r\n";
  dirty: boolean;
  addedHeader: boolean;
}
export function parseEnv(text: string): EnvFile;
export function serializeEnv(env: EnvFile): string;
export function ensureEnv(env: EnvFile, key: string, value: string): string;
export function isPlaceholder(value: string): boolean;
export function fillEnv(
  env: EnvFile,
  options?: { dbPort?: number; secret?: (encoding: "base64url" | "hex") => string },
): Array<{ key: string; what: string }>;
export function aiStatus(values: Map<string, string>): {
  provider: string | undefined;
  keyVar: string;
  configured: boolean;
};

export function composeDatabaseUrl(port: number, database?: string): string;
export function isComposeDatabaseUrl(url: string): boolean;
export function isLocalDatabaseUrl(url: string): boolean;
export function withDatabase(url: string, database: string): string;
export function atLeast(version: string, min: string): boolean;

export function providerNames(root?: string): string[];
export function demoAccounts(root?: string): {
  password: string | undefined;
  pin: string | undefined;
  accounts: Array<{ email: string; name: string }>;
};
export function searchIndexStatements(root?: string): string[];

export function pnpmCommand(
  env?: Record<string, string | undefined>,
  platform?: string,
): { cmd: string; pre: string[]; shell: boolean };

export function main(argv?: string[]): Promise<void>;
