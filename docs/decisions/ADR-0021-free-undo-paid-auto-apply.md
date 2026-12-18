# ADR-0021: Undo on every plan, auto-apply on Pro

- Status: Accepted
- Date: 2026-12-18
- Decider: owner
- Source: Owner, answering the WP4 question in [assignment-plan](../diploma/plans/assignment-plan.md) on 2026-12-18 ("Да, Undo безплатен")

## Context

Undo was a Pro entitlement (`undoApply`, `src/lib/entitlements.ts`). Auto-apply of small plans is allowed only where undo exists (`src/server/llm/orchestrator/autoApply.ts:59`), so the same flag sold both features.

The diploma assignment asks for human control over every change an agent makes. Selling the way back after a confirmed change makes that control a premium: a Free user who confirms a wrong plan has to repair it by hand.

## Options considered

- **Keep undo on Pro.** Simple, and nothing changes. But the safety net the agents rely on depends on the plan, and the thesis cannot describe undo as part of the agents' control.
- **Undo on every plan; auto-apply stays on Pro behind a new flag.** Undo stops being something you pay for. The convenience of not confirming small plans is still what you pay for.
- **Undo and auto-apply both free.** Pro loses a visible benefit, and auto-apply is the one feature that skips the human. That is the part worth keeping deliberate.

## Decision

- `undoApply` is `true` on Free, Pro and Team. The server keeps reading it, so a future plan could still withhold it.
- The new flag `autoApplySmall` (Free `false`, Pro and Team `true`) gates auto-apply of small task and note plans.
- Auto-apply needs both `autoApplySmall` and `undoApply`. A change that saves itself with no way back is never produced.
- The settings screen says that auto-apply comes with Pro and that undo is in every plan.

## Consequences

- Every user can undo a task or notes plan within the 10-minute window (`UNDO_WINDOW_MS`, `src/server/llm/undo.ts:54`).
- Undo for the other agents (WP4.3, [ADR-0018](ADR-0018-membership-undo.md)) is free too.
- Pro still differs from Free in auto-apply, among its other flags.

## Enforced by

`tests/server/entitlementEnforcement.test.ts` ("grants undo on every plan", and the gate scan for `autoApplySmall`), `tests/lib/entitlements.test.ts`, `tests/integration/autoApply.test.ts`.
