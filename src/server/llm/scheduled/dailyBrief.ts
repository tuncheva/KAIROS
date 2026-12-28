/**
 * B-1 — A6, the Briefing Agent.
 *
 * The one agent that speaks first. Read-only, so it has no draft/confirm/apply
 * lifecycle at all: there is nothing to approve, because there is nothing to
 * undo.
 *
 * The division of labour with `riskRadar.ts` is the point. The radar counts —
 * deterministically, in Postgres — and A6 writes. Handing the model four hundred
 * task rows and asking for a summary would be slower, costlier, and wrong about
 * the numbers; handing it eight already-computed findings and asking for four
 * sentences is exactly the job it is good at. It also degrades well: if the model
 * is unavailable or the user's system budget is spent, the brief still goes out,
 * assembled from the findings without a model call.
 *
 * Written in the user's saved language, because a brief that arrives unprompted
 * in the wrong language is worse than no brief.
 */

import "server-only";
import { toPlainText } from "~/server/llm/core/plainText";

import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";

import type { TRPCContext } from "~/server/api/trpc";
import { events, projects, tasks, users } from "~/server/db/schema";
import { DEFAULT_TIME_ZONE, isValidTimeZone, localDayKeyIn } from "~/lib/timezone";
import { createLogger } from "~/server/logger";
import { DEFAULT_AGENT_NAMES } from "~/lib/agentNames";
import type { AgentSettingValue } from "~/lib/agentSettings";
import { chatCompletion } from "~/server/llm/core/modelClient";
import { LOCALE_NAMES, type SupportedLocale } from "~/server/llm/context/a1ContextBuilder";
import {
  loadVisibleScope,
  visibleProjectsWhere,
} from "~/server/llm/tools/a1/scope";

import type { Finding } from "./riskRadar";

const log = createLogger("llm.dailyBrief");

export interface BriefFacts {
  dueToday: Array<{ id: number; title: string; projectTitle: string }>;
  overdue: number;
  completedYesterday: number;
  eventsToday: Array<{ id: number; title: string }>;
  openFindings: number;
}

/** The zone's offset from UTC, in ms, at this instant (seconds precision). */
function zoneOffsetMs(timeZone: string, at: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);
  const read = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  const wall = Date.UTC(read("year"), read("month") - 1, read("day"), read("hour"), read("minute"), read("second"));
  return wall - Math.floor(at.getTime() / 1000) * 1000;
}

/** The instant local midnight starts the given civil day in this zone. */
function localMidnight(timeZone: string, year: number, month: number, day: number): Date {
  const guess = Date.UTC(year, month - 1, day);
  // Twice: the offset at the guess can differ from the offset at midnight
  // itself when a DST change falls between them.
  const first = guess - zoneOffsetMs(timeZone, new Date(guess));
  return new Date(guess - zoneOffsetMs(timeZone, new Date(first)));
}

/**
 * Where yesterday, today and tomorrow begin for someone in `timeZone` at `now`.
 *
 * The brief is sent at the user's local hour, so "today" has to be their local
 * day too: by UTC, a task due at 01:00 in Sofia was already overdue, and at
 * 07:00 in Tokyo the whole brief described yesterday.
 */
export function localDayBounds(
  timeZone: string,
  now: Date,
): { yesterday: Date; startOfDay: Date; endOfDay: Date } {
  const zone = isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  const [y, m, d] = localDayKeyIn(zone, now).split("-").map(Number) as [number, number, number];
  return {
    yesterday: localMidnight(zone, y, m, d - 1),
    startOfDay: localMidnight(zone, y, m, d),
    endOfDay: localMidnight(zone, y, m, d + 1),
  };
}

/**
 * Gather the day's numbers.
 *
 * All computed in SQL against the caller's visible scope, so the brief can never
 * mention a project the user cannot open.
 */
export async function collectBriefFacts(
  ctx: TRPCContext,
  userId: string,
  findings: Finding[],
  now: Date = new Date(),
): Promise<BriefFacts> {
  const scope = await loadVisibleScope(ctx, userId, { workspaces: "all" });
  const visible = await ctx.db
    .select({ id: projects.id, title: projects.title })
    .from(projects)
    .where(visibleProjectsWhere(scope));

  const titleById = new Map(visible.map((p) => [p.id, p.title]));
  const projectIds = visible.map((p) => p.id);

  const [zoneRow] = await ctx.db
    .select({ timeZone: users.timezone })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const { startOfDay, endOfDay, yesterday } = localDayBounds(
    zoneRow?.timeZone ?? DEFAULT_TIME_ZONE,
    now,
  );

  if (!projectIds.length) {
    return {
      dueToday: [],
      overdue: 0,
      completedYesterday: 0,
      eventsToday: [],
      openFindings: findings.length,
    };
  }

  const [dueTodayRows, overdueRow, completedRow, eventRows] = await Promise.all([
    ctx.db
      .select({ id: tasks.id, title: tasks.title, projectId: tasks.projectId })
      .from(tasks)
      .where(
        and(
          inArray(tasks.projectId, projectIds),
          eq(tasks.assignedToId, userId),
          gte(tasks.dueDate, startOfDay),
          lt(tasks.dueDate, endOfDay),
        ),
      )
      .limit(10),

    ctx.db
      .select({ count: sql<number>`count(*)`.mapWith(Number) })
      .from(tasks)
      .where(
        and(
          inArray(tasks.projectId, projectIds),
          eq(tasks.assignedToId, userId),
          lt(tasks.dueDate, startOfDay),
          sql`${tasks.status} <> 'completed'`,
        ),
      )
      .then((r) => r[0]),

    ctx.db
      .select({ count: sql<number>`count(*)`.mapWith(Number) })
      .from(tasks)
      .where(
        and(
          inArray(tasks.projectId, projectIds),
          gte(tasks.completedAt, yesterday),
          lt(tasks.completedAt, startOfDay),
        ),
      )
      .then((r) => r[0]),

    ctx.db
      .select({ id: events.id, title: events.title })
      .from(events)
      .where(and(gte(events.eventDate, startOfDay), lt(events.eventDate, endOfDay)))
      .limit(5),
  ]);

  return {
    dueToday: dueTodayRows.map((r) => ({
      id: r.id,
      title: r.title,
      projectTitle: titleById.get(r.projectId) ?? "",
    })),
    overdue: overdueRow?.count ?? 0,
    completedYesterday: completedRow?.count ?? 0,
    eventsToday: eventRows,
    openFindings: findings.length,
  };
}

/**
 * Keep only the sections the user asked their brief to cover.
 *
 * Applied before the empty check, so a morning whose only news sits in a
 * section they switched off stays quiet rather than sending an empty brief.
 * Findings are still detected and recorded by the radar either way — "risks"
 * off only keeps them out of this message.
 */
export function narrowBriefToSections(
  facts: BriefFacts,
  findings: Finding[],
  sections: AgentSettingValue<"daily_brief.sections">,
): { facts: BriefFacts; findings: Finding[] } {
  const keep = new Set<string>(sections);
  const risks = keep.has("risks");
  return {
    facts: {
      ...facts,
      dueToday: keep.has("dueToday") ? facts.dueToday : [],
      overdue: keep.has("dueToday") ? facts.overdue : 0,
      eventsToday: keep.has("events") ? facts.eventsToday : [],
      openFindings: risks ? facts.openFindings : 0,
    },
    findings: risks ? findings : [],
  };
}

/** True when there is genuinely nothing worth interrupting someone for. */
export function briefIsEmpty(facts: BriefFacts, findings: Finding[]): boolean {
  return (
    facts.dueToday.length === 0 &&
    facts.overdue === 0 &&
    facts.eventsToday.length === 0 &&
    findings.length === 0
  );
}

/**
 * The brief without a model call.
 *
 * Not a degraded mode so much as the floor: it is always correct, because it only
 * restates numbers that were computed in SQL. A6's contribution on top is tone
 * and prioritisation, not facts.
 */
export function fallbackBrief(facts: BriefFacts, findings: Finding[]): string {
  const parts: string[] = [];

  if (facts.dueToday.length) {
    parts.push(
      `${String(facts.dueToday.length)} task(s) due today: ${facts.dueToday
        .slice(0, 3)
        .map((t) => t.title)
        .join(", ")}.`,
    );
  }
  if (facts.overdue) parts.push(`${String(facts.overdue)} overdue.`);
  if (facts.eventsToday.length) {
    parts.push(
      `Events today: ${facts.eventsToday.map((e) => e.title).join(", ")}.`,
    );
  }
  for (const finding of findings.slice(0, 3)) parts.push(finding.title + ".");

  return parts.join(" ") || "Nothing needs your attention today.";
}

/**
 * Write the brief.
 *
 * Falls back to {@link fallbackBrief} on any model failure — a brief that goes
 * out plainly beats a brief that does not go out.
 */
export async function writeBrief(input: {
  facts: BriefFacts;
  findings: Finding[];
  userName: string | null;
  locale: SupportedLocale;
  /** What the workspace calls this agent. Defaults to the Greek persona. */
  agentName?: string;
}): Promise<string> {
  const { facts, findings, locale } = input;

  try {
    const res = await chatCompletion({
      // The strong tier: this is the one piece of writing the user reads before
      // they have asked anything, so it is the wrong place to save a fraction of
      // a cent.
      temperature: 0.4,
      maxTokens: 2_000,
      purpose: "a6.dailyBrief",
      messages: [
        {
          role: "system",
          content: `You are ${input.agentName ?? DEFAULT_AGENT_NAMES.daily_brief}, the KAIROS Daily Brief — the assistant's one unprompted message of the day.

Write 2-4 short sentences for ${input.userName ?? "the user"} about their working day.

Rules:
- Use ONLY the facts given. Never invent a number, a name or a deadline.
- Lead with what is most urgent or most surprising, not with a greeting.
- Say what to do about it, briefly, where it is obvious.
- No headings, no bullet points, no markdown — this is read inside a notification.
- Warm and direct. Never apologetic, never breathless.
- If the day looks genuinely quiet, say so in one sentence and stop.
- Write entirely in ${LOCALE_NAMES[locale]}.

Reply with the brief text only.`,
        },
        {
          role: "user",
          content: JSON.stringify({
            dueToday: facts.dueToday,
            overdueCount: facts.overdue,
            completedYesterday: facts.completedYesterday,
            eventsToday: facts.eventsToday,
            risks: findings.map((f) => ({
              severity: f.severity,
              title: f.title,
              detail: f.detail,
            })),
          }),
        },
      ],
    });

    const text = toPlainText(res.content);
    return text.length > 0 ? text : fallbackBrief(facts, findings);
  } catch (err) {
    log.warn("brief generation failed, sending the plain version", { err });
    return fallbackBrief(facts, findings);
  }
}
