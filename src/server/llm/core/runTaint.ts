/**
 * ADR-0012: what a run has read, and what that rules out.
 *
 * Text a model reads can carry instructions, and a small plan that applies on
 * its own has no human between that text and the write. The decision:
 *
 * - a run that read other users' public events or a fetched document applies
 *   nothing on its own — every plan waits for Confirm;
 * - content written by teammates inside the workspace (tasks, comments,
 *   notes) does not stop auto-apply: the small-plan limits and Undo cover it;
 * - a memory write after reading anything not written by the user needs the
 *   user's explicit confirmation.
 *
 * The run's state lives in async-local storage, like the run budget, because
 * the reads happen in the tool loop and the decisions are made elsewhere — in
 * the handoff dispatcher and inside the memory tool. Outside a run nothing is
 * recorded and nothing is refused.
 */

import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";

/** Tools whose results hold other users' public content or a fetched document. */
const PUBLIC_OR_FETCHED = new Set([
  "listEventsPublic",
  "listEventRsvps",
  "searchDocuments",
  // Its results include the public event feed.
  "searchWorkspace",
]);

/** Tools whose results hold only what the user wrote or the session itself. */
const USERS_OWN = new Set([
  "getSessionContext",
  "rememberFact",
  "forgetFact",
  "scheduleReminder",
  "listReminders",
  "cancelReminder",
]);

interface TaintState {
  /** Read other users' public content or a fetched document. */
  publicOrFetched: boolean;
  /** Read anything the user did not write. */
  notUsersOwn: boolean;
}

const storage = new AsyncLocalStorage<TaintState>();

/** Run `fn` as one run whose reads are tracked. */
export function withRunTaint<T>(fn: () => Promise<T>): Promise<T> {
  if (storage.getStore()) return fn();
  return storage.run({ publicOrFetched: false, notUsersOwn: false }, fn);
}

/** Called by the tool loop for every tool that ran and returned a result. */
export function noteToolRead(toolName: string): void {
  const state = storage.getStore();
  if (!state) return;
  if (PUBLIC_OR_FETCHED.has(toolName)) state.publicOrFetched = true;
  if (!USERS_OWN.has(toolName)) state.notUsersOwn = true;
}

/** Whether a result of this tool is content from outside the workspace. */
export function isPublicOrFetched(toolName: string): boolean {
  return PUBLIC_OR_FETCHED.has(toolName);
}

/** May a small plan be applied without Confirm in this run? */
export function mayAutoApplyInRun(): boolean {
  return !storage.getStore()?.publicOrFetched;
}

/** May memory be written without the user confirming it first? */
export function mayWriteMemoryInRun(): boolean {
  return !storage.getStore()?.notUsersOwn;
}
