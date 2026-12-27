/**
 * Types for scripts/setup-smoke.mjs, plain JavaScript like scripts/setup.mjs.
 * Used by tests/scripts/setup-smoke.test.ts.
 */

export interface SmokeCheck {
  name: string;
  method: "GET" | "POST";
  path: string;
  body?: string;
  /** null when the response is right, otherwise what is wrong with it. */
  check: (res: Response, base: string) => string | null;
}
export const CHECKS: SmokeCheck[];

export interface SmokeResult {
  name: string;
  method: string;
  path: string;
  problem: string | null;
}
export function runChecks(
  base: string,
  options?: { checks?: SmokeCheck[]; fetchImpl?: typeof fetch },
): Promise<SmokeResult[]>;

export function waitForServer(
  base: string,
  options?: { timeoutMs?: number; intervalMs?: number; fetchImpl?: typeof fetch },
): Promise<boolean>;

export function checkServerLog(text: string): string | null;

export function parseArgs(argv: string[]): { base: string; log: string | undefined };
