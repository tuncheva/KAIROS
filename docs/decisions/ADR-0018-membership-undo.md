# ADR-0018: Undo for membership changes

- Status: Accepted
- Date: 2026-12-18
- Decider: owner
- Source: Open question 3 in [harness-plan-2026-11-09](../agents/harness-plan-2026-11-09.md) §8; accepted by the owner on 2026-12-18 ("Да, по препоръката"), WP4 of [assignment-plan](../diploma/plans/assignment-plan.md)

## Context

Undo covers tasks and notes. Role changes, member removals and invites from Solon (org_admin, `src/server/llm/schemas/a5OrgAdminSchemas.ts`) can only be confirmed, not undone.

## Options considered

- **Store the inverse operation and offer undo where it is safe.** A role or a permission flag has one earlier value, and an invite can be revoked, so the inverse is exact.
- **Keep every membership change confirm-only.** Simple, but a wrong role change then has to be found and reverted by hand.
- **Undo for removal as well.** Removing someone deletes their membership row and notifies them (`noticeMemberRemoved`, `src/server/llm/orchestrator/a5OrgAdmin.ts:650`). Adding them back cannot take the notice back, so the undo would claim more than it does.

## Decision

- Role change: undo restores the previous role.
- Permission change: undo restores each flag's previous value.
- Invite: undo revokes the invite while it is still pending. An accepted invite is not undone.
- Member removal stays confirm-only. The confirm card warns that it cannot be undone.
- Undo does not overwrite a change made by someone else after the apply. A role or flag that no longer has the value the plan set is reported as a conflict and left alone.
- Undo uses the same window as tasks and notes, and is free on every plan ([ADR-0021](ADR-0021-free-undo-paid-auto-apply.md)).

## Consequences

- The org plan stores what each change replaced at apply time, and what it left (`before_json` with an after-image, `src/server/llm/orchestrator/a5OrgAdmin.ts`); undo is `undoOrgApply` in `src/server/llm/undo.ts`.
- A plan that mixes a removal with other changes can be only partly undone; the result says which part stayed.

## Enforced by

`tests/integration/applyIntegrity.test.ts` (the A5 cases: undo puts a role back and cancels the invite, leaves a membership changed since, reports a removal as not undoable, and happens once).
