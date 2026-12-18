/**
 * Effects that must wait until a transaction has committed.
 *
 * An agent's plan is applied in one database transaction (`planGateway.ts`), so
 * a failure half-way leaves nothing behind. What a transaction cannot take back
 * is anything that already left the database: a socket frame telling a browser
 * about a notification row, or a push to a phone. Sent from inside the
 * transaction, those would announce rows that a rollback then removes.
 *
 * The code that sends them (`notifications/dispatch.ts`) is shared with the
 * routers, which run no transaction. So instead of threading a flag through
 * every caller, the transaction opens a scope, and `afterCommit` queues an effect
 * while a scope is open and runs it at once while none is. The gateway runs the
 * queue after commit and drops it after a rollback.
 *
 * Effects get the database handle from outside the transaction
 * (`outsideTransaction`), because by the time they run the transaction's own
 * connection has been released.
 */

import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";

import { createLogger } from "~/server/logger";

const log = createLogger("db.afterCommit");

type Effect = () => unknown;

interface Scope {
  effects: Effect[];
  /** The database handle the transaction was opened from. */
  db: unknown;
}

const scope = new AsyncLocalStorage<Scope>();

/** Run one effect, reporting but never rethrowing what it throws. */
function runEffect(effect: Effect): void {
  try {
    const result = effect();
    if (result instanceof Promise) {
      result.catch((err: unknown) =>
        log.error("after-commit effect failed", { err }),
      );
    }
  } catch (err) {
    log.error("after-commit effect failed", { err });
  }
}

/**
 * Queue `effect` until the surrounding transaction commits, or run it now when
 * there is no transaction scope.
 */
export function afterCommit(effect: Effect): void {
  const current = scope.getStore();
  if (current) current.effects.push(effect);
  else runEffect(effect);
}

/**
 * The handle to use for work that runs after commit: the one the transaction was
 * opened from inside a scope, `db` itself outside one.
 */
export function outsideTransaction<D>(db: D): D {
  const current = scope.getStore();
  return current ? (current.db as D) : db;
}

/**
 * Run `fn` with a scope open, and return its value with the effects it queued.
 *
 * The caller decides what happens to them: `flushAfterCommit` once the
 * transaction has committed, nothing if it rolled back.
 */
export async function collectAfterCommit<T>(
  db: unknown,
  fn: () => Promise<T>,
): Promise<{ value: T; effects: Effect[] }> {
  const effects: Effect[] = [];
  const value = await scope.run({ effects, db }, fn);
  return { value, effects };
}

/** Run queued effects in order. Outside any scope, so nothing is queued again. */
export function flushAfterCommit(effects: Effect[]): void {
  scope.exit(() => {
    for (const effect of effects) runEffect(effect);
  });
}
