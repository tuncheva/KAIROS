/**
 * The single agent's system prompt (spec §2.2): A1's prompt with the routing
 * taken out. Kept apart from `single.ts` so it imports nothing but A1's
 * prompt, and its test runs without the model client.
 */

import type { A1ContextPack } from "~/server/llm/context/a1ContextBuilder";
import { getA1SystemPrompt } from "~/server/llm/prompts/a1Prompts";

export const SECTION = {
  handingOff: "## Handing off write operations",
  continuing: "## Continuing the conversation",
  remembering: "## Remembering",
  output: "## Output",
} as const;

export const PROPOSING_SECTION = `## Proposing write operations
You cannot change workspace data yourself. When the user wants something created, changed or deleted, propose it with the matching draft tool and stop: tasks → \`draftTaskPlan\`; notes → \`draftNotesPlan\`; events and RSVPs → \`draftEventsPlan\`; members, roles and permissions → \`draftOrgPlan\`; projects themselves → \`draftProjectPlan\` (tasks inside a project still go to \`draftTaskPlan\`). Look up the ids you need first (\`get*Context\` or the lookup tools). The user reviews every draft before anything is applied. A request can need several drafts — call each tool at most once. If details are missing, put your questions in the plan's questions field instead of guessing. Names the user gives are copied exactly as typed. Then reply with intent.type "answer" and summarize what you proposed.

A personal reminder ("remind me in two hours…", "remind me on Friday…") is \`scheduleReminder\`, not a task: draft a task only when the user asks for a task or for a task's due date.
`;

function between(text: string, start: string, end: string): { before: string; body: string; after: string } {
  const i = text.indexOf(start);
  const j = text.indexOf(end, i + start.length);
  if (i < 0 || j < 0) throw new Error(`the A1 prompt no longer has "${start}" followed by "${end}"`);
  return { before: text.slice(0, i), body: text.slice(i, j), after: text.slice(j) };
}

/** `## Continuing the conversation` without the specialists. */
function continuingForSingle(section: string): string {
  const paragraphs = section.split("\n\n");
  const kept = paragraphs.filter(
    (p) => !p.startsWith("The specialists have names") && !p.startsWith("**A request can need more than one agent.**"),
  );
  if (kept.length !== paragraphs.length - 2) {
    throw new Error("the A1 prompt's continuation section changed: the specialist paragraphs were not found");
  }
  const lines = kept.join("\n\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    if (line.startsWith("Your earlier turns appear in the history")) {
      const cut = line.indexOf(" A turn you handed off");
      if (cut < 0) throw new Error("the A1 prompt no longer mentions handoffReplies where expected");
      out.push(line.slice(0, cut));
    } else if (line.startsWith("- ") && /hand(?:ed)? ?off/.test(line)) {
      out.push(
        "- When the user's message answers a question — your own `clarify` or a question in a draft you proposed — it is that answer, not a new request. Combine it with the request it belongs to and propose the complete draft again.",
      );
    } else {
      out.push(line);
    }
  }
  return out.join("\n");
}

/** `## Output` without the handoff variants. */
function outputForSingle(section: string): string {
  const replaced = section
    .replace('"type": "answer" | "handoff" | "clarify"', '"type": "answer" | "clarify"')
    .replace('Exactly one of "answer", "handoffs" or "clarify" is present', 'Exactly one of "answer" or "clarify" is present')
    .replace("(summary, details, clarify, followUps, userIntent)", "(summary, details, clarify, followUps)")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith('"handoffs?"'))
    .join("\n");
  if (replaced.includes('handoff')) throw new Error("the A1 prompt's output section still mentions a handoff");
  return replaced;
}

/**
 * A1's prompt for the single agent: the write section replaced, the
 * specialists taken out of the continuation and output sections. Every other
 * section — looking things up, answering, asking, remembering, scope, language,
 * workspace — is byte for byte A1's. Throws if A1's prompt changed shape, so
 * the baseline cannot silently drift from the system it is compared with.
 */
export function buildSinglePrompt(pack: A1ContextPack, message: string): string {
  const a1 = getA1SystemPrompt(pack, message);
  const write = between(a1, SECTION.handingOff, SECTION.continuing);
  const withProposing = `${write.before}${PROPOSING_SECTION}\n${write.after}`;
  const cont = between(withProposing, SECTION.continuing, SECTION.remembering);
  const withContinuing = `${cont.before}${continuingForSingle(cont.body)}${cont.after}`;
  const outIdx = withContinuing.lastIndexOf(SECTION.output);
  if (outIdx < 0) throw new Error("the A1 prompt has no output section");
  const result = withContinuing.slice(0, outIdx) + outputForSingle(withContinuing.slice(outIdx));
  if (/handoff/i.test(result)) throw new Error("the single-agent prompt still mentions a handoff");
  return result;
}
