/**
 * How long an applied plan can be undone.
 *
 * Ten minutes matches the confirmation token's lifetime. Longer would mean
 * undoing work colleagues have since built on; shorter would not survive someone
 * being interrupted right after clicking Apply, which is exactly when they
 * notice the mistake.
 *
 * Here rather than beside the undo code so that A1's prompt can tell the user
 * the same number without importing the database layer.
 */
export const UNDO_WINDOW_MS = 10 * 60 * 1000;

export const UNDO_WINDOW_MINUTES = UNDO_WINDOW_MS / 60_000;
