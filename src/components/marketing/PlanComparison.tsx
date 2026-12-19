import { Check } from "~/components/ui/icons.server";
import {
  entitlementsForPlan,
  type Entitlements,
  type PlanId,
} from "~/lib/entitlements";
import { PLAN_CATALOGUE } from "~/lib/plans";

/**
 * Every plan, line by line, under the three cards.
 *
 * The cards sell; this answers "so what exactly do I lose on Free?". Each row
 * reads its value from `~/lib/entitlements` (or `~/lib/plans` for seats), which
 * is what the app itself gates on, so the table cannot promise a plan something
 * the code does not give it. Only features the cards already advertise appear:
 * entitlements also carries roadmap flags, and listing those here would make a
 * public claim nobody has made yet.
 */

type Cell = boolean | string;

interface Row {
  label: string;
  value: (e: Entitlements, plan: PlanId) => Cell;
}

interface Group {
  title: string;
  rows: Row[];
}

const EXPORT_LABEL = { csv: "CSV", markdown: "Markdown", ics: "ICS" } as const;

const GROUPS: Group[] = [
  {
    title: "Assistant",
    rows: [
      // Every plan has all five conversational agents and unlimited confirm &
      // apply — the line the pricing is drawn on is what runs unprompted.
      { label: "All 5 conversational agents", value: () => true },
      { label: "Unlimited confirm & apply", value: () => true },
      { label: "AI requests per day", value: (e) => String(e.aiRequestsPerDay) },
      {
        label: "Conversation history",
        value: (e) => (e.historyDays === null ? "Unlimited" : `${e.historyDays} days`),
      },
      { label: "Daily Brief and Risk Radar", value: (e) => e.scheduledAgents },
      { label: "Per-agent memory", value: (e) => e.perAgentMemory },
    ],
  },
  {
    title: "Workspace and control",
    rows: [
      { label: "Documents the agents can read and cite", value: (e) => e.documents },
      { label: "Calendar sync", value: (e) => e.calendarSync },
      { label: "API keys and webhooks", value: (e) => e.apiAccess },
      { label: "Undo an applied plan", value: (e) => e.undoApply },
      { label: "Plan diffs", value: (e) => e.planDiff },
      { label: "Tool inspector", value: (e) => e.toolInspector },
      {
        label: "Export",
        value: (e) => e.exportFormats.map((f) => EXPORT_LABEL[f]).join(", "),
      },
    ],
  },
  {
    title: "Organization",
    rows: [
      { label: "Org Admin agent", value: (e) => e.orgAdminAgent },
      { label: "Shared organization memory", value: (e) => e.sharedOrgMemory },
      { label: "Risk Radar across the whole org", value: (e) => e.orgWideRiskRadar },
      { label: "Audit trail of applied changes", value: (e) => e.auditTrail },
      { label: "Priority model tier on long turns", value: (e) => e.priorityModel },
      {
        label: "Minimum seats",
        value: (_e, plan) => String(PLAN_CATALOGUE[plan].minimumSeats),
      },
    ],
  },
];

const PLANS = ["free", "pro", "team"] as const;

export function PlanComparison() {
  return (
    <section aria-labelledby="compare-heading" className="mt-24">
      <p className="flex items-center gap-3 font-mono text-[11px] uppercase tracking-[0.18em] text-fg-tertiary">
        <span aria-hidden className="h-px w-8 bg-accent-primary" />
        Compare
      </p>
      <h2
        id="compare-heading"
        className="mt-5 font-display text-[clamp(1.75rem,3.5vw,2.5rem)] leading-[1.1] font-normal tracking-[-0.02em] text-fg-primary"
      >
        Every plan, line by line
      </h2>

      {/* Scrolls sideways on a phone rather than squeezing four columns into
          390px; the feature column stays pinned so a row never loses its
          label. `relative` keeps the visually hidden "Included" labels inside
          the scroller: positioned against the page instead, they stretched it
          sideways on a phone. */}
      <div className="relative mt-10 overflow-x-auto rounded-lg border border-border-medium">
        <table className="w-full min-w-[480px] table-fixed border-collapse text-left text-[13px] sm:text-[14px]">
          <caption className="sr-only">
            Features included in the Free, Pro and Team plans
          </caption>
          <thead>
            <tr className="border-b border-border-medium">
              <th
                scope="col"
                className="sticky left-0 z-10 w-[34%] bg-bg-primary px-4 py-4 font-mono sm:px-5 text-[11px] font-normal uppercase tracking-[0.18em] text-fg-tertiary"
              >
                Feature
              </th>
              {PLANS.map((plan) => (
                <th
                  key={plan}
                  scope="col"
                  className={`px-3 py-4 text-center font-normal sm:px-5 ${
                    plan === "pro" ? "bg-bg-elevated" : ""
                  }`}
                >
                  <span className="block font-mono text-[11px] uppercase tracking-[0.18em] text-fg-tertiary">
                    {plan}
                  </span>
                  <span className="mt-1 block font-display text-[17px] text-fg-primary">
                    {PLAN_CATALOGUE[plan].name}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          {GROUPS.map((group) => (
            <tbody key={group.title}>
              <tr>
                <th
                  scope="colgroup"
                  colSpan={4}
                  className="sticky left-0 bg-bg-primary px-4 pt-7 pb-2 font-mono sm:px-5 text-[11px] font-normal uppercase tracking-[0.18em] text-fg-tertiary"
                >
                  {group.title}
                </th>
              </tr>
              {group.rows.map((row) => (
                <tr
                  key={row.label}
                  className="k-compare-row border-t border-border-light"
                >
                  <th
                    scope="row"
                    className="sticky left-0 bg-bg-primary px-4 py-3.5 font-normal text-fg-secondary sm:px-5"
                  >
                    {row.label}
                  </th>
                  {PLANS.map((plan) => (
                    <td
                      key={plan}
                      className={`px-3 py-3.5 text-center sm:px-5 ${
                        plan === "pro" ? "bg-bg-elevated" : ""
                      }`}
                    >
                      <CellValue value={row.value(entitlementsForPlan(plan), plan)} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          ))}
        </table>
      </div>
      {/* Below `sm` the table is wider than the screen; say so, or the Team
          column reads as missing. */}
      <p className="mt-3 font-mono text-[11px] uppercase tracking-[0.18em] text-fg-tertiary sm:hidden">
        Swipe the table sideways to see every plan
      </p>
    </section>
  );
}

function CellValue({ value }: { value: Cell }) {
  if (value === true) {
    return (
      <>
        <Check
          size={17}
          strokeWidth={2.25}
          aria-hidden
          className="mx-auto text-accent-primary"
        />
        <span className="sr-only">Included</span>
      </>
    );
  }
  if (value === false) {
    // A short hairline, not a dash character: a glyph renders in whatever font
    // the OS supplies (docs/theme.md §5). Quaternary ink is the 3:1 step meant
    // for marks like this.
    return (
      <>
        <span aria-hidden className="mx-auto block h-px w-3 bg-fg-quaternary" />
        <span className="sr-only">Not included</span>
      </>
    );
  }
  return <span className="text-fg-primary">{value}</span>;
}
