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
    { source: "a3Prompts.ts:210", text: "Locked notes are unreadable and cannot be changed here. Their title and content are never shown to you. If the user asks about a note you cannot find, it may be a locked one: say so and suggest Notes." },
    { source: "a3Prompts.ts:213", text: "Never include sensitive data (passwords, PINs, tokens) in note content." },
    { source: "a3Prompts.ts:218", text: "For UPDATE: nextContent replaces the note's whole text. Start from the note's complete content (under THE USER'S NOTES), change only what the user asked for, and copy everything else exactly — same wording, order and line breaks. To add a line, nextContent is the old text plus the new line." },
    { source: "a3Prompts.ts:244", text: "If the user asks to change a note whose complete content you were not given (locked, shown only in part, or not included), do not propose nextContent; add an entry to blocked with a clear reason instead." },
    { source: "a3Prompts.ts:245", text: "Set requiresUnlocked=false on every update." },
    { source: "a3Prompts.ts:246", text: "For deletes, only include them when clearly requested, and always set dangerous=true with a strong reason." },
    { source: "a3Prompts.ts:250", text: "CRITICAL: If the user communicates in Bulgarian, all note content, summary, and reasons MUST be in Bulgarian." },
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
    { source: "a5Prompts.ts:59", text: "**Match the operation to the user's own capability.** `myRole` and `myFlags` say what they may do: role and permission changes need `myRole` \"admin\" and `canManageRoles`; removals need `myRole` \"admin\" and `canKickMembers`; invites need `myRole` \"admin\" or `canAddMembers`. Only an admin with `canManageRoles` may invite someone as an admin; anyone else may invite only with a role whose capabilities they hold themselves in `myFlags`. Do not invite someone who is already in the member list. Do not propose what they cannot authorize — it would be refused when they apply it." },
    { source: "a5Prompts.ts:60", text: "**Identify people exactly.** Use the `userId` from the member list, and put their display name in `targetName`. Never guess an id. If the name the user gave matches more than one member, or none, ask in `questions` and propose nothing for that person." },
  ],
  projects: [
    { source: "a6Prompts.ts:72", text: "**Propose only what was asked.** A rename request is not an invitation to also archive." },
    { source: "a6Prompts.ts:73", text: "**Use real project ids.** Every project in getProjectsContext has an `id`. Use it in `updates` and `archives`. Never guess or invent one." },
    { source: "a6Prompts.ts:74", text: "**Include a `projectTitle`** in every update and archive — it is shown on the confirm card so the user can verify without reading ids." },
    { source: "a6Prompts.ts:75", text: "**Flag collaborator impact.** If archiving a project has active tasks or collaborators, put a warning in `warnings`." },
    { source: "a6Prompts.ts:76", text: "**Ask when ambiguous.** If the user said \"Archive the Alpha project\" and there are two projects with \"Alpha\" in the name, ask in `questions` and propose nothing for that one." },
    { source: "a6Prompts.ts:77", text: "**Do not propose what is not visible.** Only the projects in getProjectsContext are reachable." },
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
