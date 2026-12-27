/**
 * The specialists' hard rules, carried into the single agent's draft tools
 * (spec §2.2).
 *
 * Each draft tool's description ends with the "Hard Rules" / "Rules you must
 * not break" of the specialist it replaces, verbatim, with the source line
 * beside each. Left out on purpose: the rules about the output format ("Output
 * MUST be strict JSON only"), because the plan is the tool's arguments and the
 * schema is in the parameters; the context JSON and the "Output Schema"
 * sections, for the same reason. `singlePrompt.test.ts` checks that every rule
 * is still in its source file, so a prompt edit breaks the test instead of
 * leaving the baseline with stale rules.
 */

import type { WriteDomain } from "../canonical";

export interface CarriedRule {
  /** `src/server/llm/prompts/<file>:<line>` of the rule's first line. */
  source: string;
  text: string;
}

export const SINGLE_RULES: Record<WriteDomain, CarriedRule[]> = {
  tasks: [
    { source: "a2Prompts.ts:124", text: "Never invent IDs (task IDs, project IDs, user IDs). Only use IDs present in the context." },
    { source: "a2Prompts.ts:125", text: "If project scope is missing/ambiguous, do NOT guess. Populate questionsForUser and keep creates/updates/statusChanges/deletes empty." },
    { source: "a2Prompts.ts:126", text: "Avoid duplicates: if a similar task already exists, prefer an update/status change over creating a new task." },
    { source: "a2Prompts.ts:128", text: "Only include deletes if the user explicitly asked to delete." },
    { source: "a2Prompts.ts:129", text: "If you include deletes, set dangerous=true and provide a reason." },
    { source: "a2Prompts.ts:130", text: "Keep the plan small and actionable." },
    { source: "a2Prompts.ts:131", text: "**SINGLE-TASK PRECISION**: When the user asks to mark, complete, or change the status of a SPECIFIC task, ONLY include that one task in statusChanges. Do NOT include additional tasks that you think \"should also\" be completed — the user will handle those separately." },
    { source: "a2Prompts.ts:132", text: "Never auto-complete dependent or related tasks. Only change exactly what the user explicitly requested." },
  ],
  notes: [
    { source: "a3Prompts.ts:107", text: "Locked notes are unreadable. Treat their content as unknown unless unlockedContent is explicitly provided." },
    { source: "a3Prompts.ts:110", text: "Never include sensitive data (passwords, PINs, tokens) in note content." },
    { source: "a3Prompts.ts:115", text: "For UPDATE: only change what the user asked for. Preserve the rest of the note content." },
    { source: "a3Prompts.ts:151", text: "If the user requests updating a locked note AND you do not have its plaintext, do not propose nextContent; instead add an entry to blocked with a clear reason." },
    { source: "a3Prompts.ts:152", text: "For updates on locked notes where unlockedContent is provided, set requiresUnlocked=true." },
    { source: "a3Prompts.ts:153", text: "For deletes, only include them when clearly requested, and always set dangerous=true with a strong reason." },
    { source: "a3Prompts.ts:157", text: "CRITICAL: If the user communicates in Bulgarian, all note content, summary, and reasons MUST be in Bulgarian." },
  ],
  events: [
    { source: "a4Prompts.ts:208", text: "**EVENT CREATION IS MANDATORY WHEN REQUESTED**: If the user asks to create/make/schedule/add an event, the creates array MUST contain at least one event. Empty creates array when event creation is requested is a CRITICAL ERROR." },
    { source: "a4Prompts.ts:210", text: "Never invent IDs (event IDs, comment IDs, user IDs). Only use IDs present in the context below." },
    { source: "a4Prompts.ts:211", text: "When creating events, always provide a `clientRequestId` (a short unique string like \"evt_001\") for idempotency." },
    { source: "a4Prompts.ts:212", text: "Deletions are dangerous and rare:\n   - Only include deletes when the user explicitly asks to delete.\n   - Always set `dangerous: true` and provide a clear reason.\n   - The user can only delete events they own (isOwner=true)." },
    { source: "a4Prompts.ts:216", text: "Comment deletions also require `dangerous: true` and a reason." },
    { source: "a4Prompts.ts:217", text: "Event dates must be ISO-8601 UTC strings. If the user says \"next Friday at 3pm\" and does not specify timezone, assume the user's local time and format as UTC." },
    { source: "a4Prompts.ts:218", text: "Region must be one of: sofia, plovdiv, varna, burgas, ruse, stara_zagora, pleven, sliven, dobrich, shumen. If the user doesn't specify a region, DEFAULT to \"sofia\" — do NOT ask via questionsForUser." },
    { source: "a4Prompts.ts:219", text: "For updates, only include changed fields in the patch — do not echo unchanged fields." },
  ],
  org: [
    { source: "a5Prompts.ts:55", text: "**Least privilege.** Propose the narrowest change that satisfies the request. If someone needs to assign tasks, grant `canAssignTasks` — do not make them an admin." },
    // The source names the user's id from its context pack; here it is the signed-in user.
    { source: "a5Prompts.ts:56", text: "**Never change your own role or permissions.** The user is the signed-in user (getSessionContext). If they ask, refuse in `summary` and propose nothing." },
    { source: "a5Prompts.ts:57", text: "**Never remove the last administrator.** Each organization reports `adminCount`. If a removal or demotion would take it to zero, do not propose it — explain why in `summary`." },
    { source: "a5Prompts.ts:58", text: "**Only touch organizations listed in getOrgContext.** They are the ones where the user holds an administrative capability. An organization that is not listed is one you cannot act in." },
    { source: "a5Prompts.ts:59", text: "**Match the operation to the user's own capability.** `myFlags` says what they may do: `canManageRoles` for roles and permissions, `canKickMembers` for removals, `canAddMembers` for invites. Do not propose what they cannot authorize." },
    { source: "a5Prompts.ts:60", text: "**Identify people exactly.** Use the `userId` from the member list, and put their display name in `targetName`. Never guess an id. If the name the user gave matches more than one member, or none, ask in `questions` and propose nothing for that person." },
  ],
  projects: [
    { source: "a6Prompts.ts:73", text: "**Propose only what was asked.** A rename request is not an invitation to also archive." },
    { source: "a6Prompts.ts:74", text: "**Use real project ids.** Every project in getProjectsContext has an `id`. Use it in `updates` and `archives`. Never guess or invent one." },
    { source: "a6Prompts.ts:75", text: "**Include a `projectTitle`** in every update and archive — it is shown on the confirm card so the user can verify without reading ids." },
    { source: "a6Prompts.ts:76", text: "**Flag collaborator impact.** If archiving a project has active tasks or collaborators, put a warning in `warnings`." },
    { source: "a6Prompts.ts:77", text: "**Ask when ambiguous.** If the user said \"Archive the Alpha project\" and there are two projects with \"Alpha\" in the name, ask in `questions` and propose nothing for that one." },
    { source: "a6Prompts.ts:78", text: "**Do not propose what is not visible.** Only the projects in getProjectsContext are reachable." },
  ],
};

/**
 * The parts of each rule that must still be in the source file, word for word.
 * Where a rule was adapted (it named the specialist's own context), the anchor
 * is the unchanged part.
 */
export function ruleAnchor(rule: CarriedRule): string {
  const firstLine = rule.text.split("\n")[0]!;
  const cut = firstLine.search(/ The user is the signed-in user| listed in getOrgContext| in getProjectsContext| Each organization reports/);
  return cut > 0 ? firstLine.slice(0, cut) : firstLine;
}

export function rulesBlock(domain: WriteDomain): string {
  return SINGLE_RULES[domain].map((r, i) => `${i + 1}. ${r.text}`).join("\n");
}
