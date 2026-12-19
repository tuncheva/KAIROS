"use client";

import { useState, type CSSProperties } from "react";
import Link from "next/link";

import {
  PLAN_CATALOGUE,
  annualMonthlyEquivalent,
  formatEuro,
  monthsFreeOnAnnual,
  priceFor,
  type BillingInterval,
} from "~/lib/plans";
import type { PlanId } from "~/lib/entitlements";
import {
  ArrowRight,
  Check,
  MessageCircle,
  Radar,
  Sparkles,
  Users,
} from "~/components/ui/icons";

/**
 * The three tiers, on the public page.
 *
 * **It sells; it does not transact.** Every button is a link to sign-up or to
 * the billing screen, never a checkout mutation — a pre-auth visitor has no
 * account to attach a subscription to, and a checkout that has to invent one
 * mid-payment is how a paid subscription ends up owned by nobody. The purchase
 * happens in Settings → Billing, one authenticated step later.
 *
 * Client-side only for the monthly/yearly toggle. Everything else it renders
 * comes from `~/lib/plans`, which the settings screen reads too — so the price a
 * visitor is quoted here and the price they are charged there cannot drift.
 */
export function PricingTable({ signedIn }: { signedIn: boolean }) {
  // Annual by default. Monthly-by-default asks every visitor to opt *into* the
  // cheaper commitment, which means most never see it — the toggle is the only
  // place the discount is mentioned. Starting here shows the better price first
  // and lets someone who wants monthly say so, which is the direction that costs
  // nothing if they do.
  const [interval, setInterval] = useState<BillingInterval>("year");

  return (
    <div className="flex flex-col gap-10">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <IntervalToggle value={interval} onChange={setInterval} />
        {/* The saving, said once, in the success family: it is good news, and
            the family is the one set of tinted pairs already checked to AA in
            both modes. Derived from the two prices rather than written as "2",
            so the claim cannot outlive the numbers that justify it. Months
            rather than a percentage because it is the unit the subscription is
            already measured in — see `monthsFreeOnAnnual`. */}
        <span className="inline-flex items-center gap-1.5 rounded-full border border-status-success-border bg-status-success-surface px-3 py-1 text-[12.5px] font-medium text-status-success-ink">
          <Sparkles size={13} aria-hidden />
          Yearly · {monthsFreeOnAnnual("pro")} months free
        </span>
      </div>

      <div className="grid gap-5 lg:grid-cols-3 lg:items-stretch">
        {(["free", "pro", "team"] as const).map((plan, index) => (
          <PlanColumn
            key={plan}
            plan={plan}
            index={index}
            interval={interval}
            signedIn={signedIn}
          />
        ))}
      </div>

      <p className="max-w-[72ch] text-[13px] leading-[1.7] text-fg-tertiary">
        Prices are per seat and exclude VAT. Paid plans can be cancelled at any
        time; access runs to the end of the period already paid for.
      </p>
    </div>
  );
}

/**
 * Monthly / yearly, as a segmented control with a sliding thumb.
 *
 * The two segments are the same width, so the thumb is one element that moves
 * by its own width (`translate-x-full`) instead of a background each button
 * paints for itself — the change reads as one thing travelling, not two things
 * blinking. The thumb is inverted ink (`bg-fg-primary`, `text-bg-primary`),
 * the same pair as the landing header's sign-in pill: it clears 17:1 in both
 * modes under every accent, where an accent fill would not.
 */
function IntervalToggle({
  value,
  onChange,
}: {
  value: BillingInterval;
  onChange: (next: BillingInterval) => void;
}) {
  return (
    <div
      role="radiogroup"
      aria-label="Billing interval"
      className="relative grid w-fit grid-cols-2 rounded-full border border-border-medium bg-bg-secondary p-1"
    >
      <span
        aria-hidden
        className={`k-plan-thumb absolute top-1 bottom-1 left-1 w-[calc(50%-4px)] rounded-full bg-fg-primary ${
          value === "year" ? "translate-x-full" : "translate-x-0"
        }`}
      />
      {(["month", "year"] as const).map((option) => (
        <button
          key={option}
          type="button"
          role="radio"
          aria-checked={value === option}
          onClick={() => onChange(option)}
          className={`relative z-10 h-9 min-w-[104px] rounded-full px-5 text-[13.5px] font-medium transition-colors duration-300 ${
            value === option
              ? "text-bg-primary"
              : "text-fg-tertiary hover:text-fg-primary"
          }`}
        >
          {option === "year" ? "Yearly" : "Monthly"}
        </button>
      ))}
    </div>
  );
}

/**
 * The billing screen, told which plan the visitor already chose.
 *
 * `section=billing` is what opens the right settings panel; `plan` and
 * `interval` are read by `BillingSettingsClient` to preselect rather than to
 * buy. Deliberately not a link that starts a checkout: the visitor has not
 * signed in yet at the point this is built, and a URL that charges someone on
 * arrival is not a URL to hand out.
 */
function billingHref(plan: "pro" | "team", interval: BillingInterval): string {
  return `/settings?section=billing&plan=${plan}&interval=${interval}`;
}

/**
 * One mark per plan, saying what the tier *does* rather than how big it is:
 * Free answers when asked, Pro watches on a schedule, Team spans people.
 */
const PLAN_ICON = {
  free: MessageCircle,
  pro: Radar,
  team: Users,
} as const;

function PlanColumn({
  plan,
  index,
  interval,
  signedIn,
}: {
  plan: PlanId;
  index: number;
  interval: BillingInterval;
  signedIn: boolean;
}) {
  const descriptor = PLAN_CATALOGUE[plan];

  // Pro is the tier the pricing memo argues for, so it is the one the layout
  // points at. Emphasis is a single highlighted column rather than a "most
  // popular" badge, which is a claim about other customers we cannot support:
  // an accent hairline round the card and an accent rule across its top —
  // accent as flat ink on a hairline, never a fill or a gradient.
  const featured = plan === "pro";
  const Icon = PLAN_ICON[plan];

  return (
    <div
      // The stagger index feeds the entrance delay in `.k-plan`.
      style={{ "--k-plan-i": index } as CSSProperties}
      // Pro leads on a phone, where the three stack and only the first is seen
      // without scrolling; from `lg` up the order is the price order again.
      className={`k-plan relative flex flex-col gap-6 rounded-lg border p-7 ${
        featured ? "order-first lg:order-none" : ""
      } ${
        featured
          ? "border-accent-primary/60 bg-bg-elevated"
          : "border-border-medium bg-bg-primary"
      }`}
    >
      {featured ? (
        <span
          aria-hidden
          className="absolute inset-x-7 top-0 h-[2px] rounded-full bg-accent-primary"
        />
      ) : null}

      <div>
        <div className="flex items-center gap-3">
          <span
            aria-hidden
            className={`inline-flex h-8 w-8 items-center justify-center rounded-sm border ${
              featured
                ? "border-accent-primary/50 text-accent-primary"
                : "border-border-medium text-fg-secondary"
            }`}
          >
            <Icon size={16} strokeWidth={1.75} />
          </span>
          <p className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-[0.18em] text-fg-tertiary">
            {plan}
            {featured ? (
              <Sparkles size={12} aria-hidden className="text-accent-primary" />
            ) : null}
          </p>
        </div>
        <h2 className="mt-3 font-display text-[28px] leading-[1.1] font-normal tracking-[-0.01em] text-fg-primary">
          {descriptor.name}
        </h2>
        <p className="mt-2 text-[14px] leading-[1.6] text-fg-secondary">
          {descriptor.tagline}
        </p>
      </div>

      <div className="text-fg-primary">
        {descriptor.pricing ? (
          <>
            <p className="flex items-baseline gap-2">
              {/* Keyed on the interval so the figure remounts, and replays its
                  entrance, each time the toggle changes it. */}
              <span
                key={interval}
                className="k-price font-display text-[44px] leading-none tracking-[-0.02em]"
              >
                {formatEuro(priceFor(plan as "pro" | "team", interval))}
              </span>
              <span className="text-[13px] text-fg-tertiary">
                per seat / {interval === "year" ? "year" : "month"}
              </span>
            </p>
            {/* Always one line tall, so the three columns keep their rows lined
                up when the toggle changes. On yearly it is the figure that makes
                the two intervals comparable — without it a visitor watches €12
                become €120 and has to do the division themselves. */}
            <p className="mt-2 min-h-[20px] text-[13px] text-fg-tertiary">
              {interval === "year"
                ? `${formatEuro(annualMonthlyEquivalent(plan as "pro" | "team"))} per seat / month, billed yearly`
                : "Billed monthly"}
            </p>
          </>
        ) : (
          <>
            <p className="font-display text-[44px] leading-none tracking-[-0.02em]">
              Free
            </p>
            {/* An empty line of the same height keeps the rows level with
                the paid columns' sub-line. */}
            <p aria-hidden className="mt-2 min-h-[20px]" />
          </>
        )}
      </div>

      <div className="h-px bg-border-light" />

      <ul className="flex flex-col gap-3">
        {descriptor.highlights.map((line) => (
          <li
            key={line}
            className="flex gap-3 text-[14px] leading-[1.55] text-fg-secondary"
          >
            {/* Decorative: the line says what is included, the tick only
                marks the row — so it is hidden from assistive technology and
                takes the accent, not an ink. */}
            <Check
              size={16}
              strokeWidth={2.25}
              aria-hidden
              className="mt-[2px] shrink-0 text-accent-primary"
            />
            {line}
          </li>
        ))}
      </ul>

      <Link
        /* A signed-out visitor is sent to the landing page, which is where this
           app's sign-in lives — not to `signInHref`, whose `reason=expired`
           would tell a first-time visitor their session had run out. Once signed
           in, every paid CTA goes straight to the screen that can actually
           start a checkout.

           The plan and interval ride along either way. Clicking "yearly Pro"
           and arriving at a billing screen defaulted to something else means
           choosing twice, and the second choice happens after the enthusiasm
           that produced the first one. For a signed-out visitor it goes through
           `callbackUrl`, which the sign-in modal already honours for same-site
           paths — the mechanism exists because a scanned invite QR had the same
           problem. */
        href={
          !signedIn
            ? plan === "free"
              ? "/"
              : `/?callbackUrl=${encodeURIComponent(billingHref(plan, interval))}`
            : plan === "free"
              ? "/dashboard"
              : billingHref(plan, interval)
        }
        /* The pill is the marketing pages' house style; `k-lift` is the
           landing's own hover (a 2px lift, an accent glow, the arrow
           travelling). The featured button is inverted ink rather than an
           accent fill: white text on the accent measures 2.0–4.0:1 under five
           of the six accents, below AA, while this pair is 17:1 or more
           everywhere. */
        className={`k-lift mt-auto flex h-12 items-center justify-center gap-2 rounded-full px-6 text-[14px] font-semibold ${
          featured
            ? "bg-fg-primary text-bg-primary"
            : "border border-border-strong text-fg-primary hover:border-accent-primary/60"
        }`}
      >
        {!signedIn
          ? plan === "free"
            ? "Start free"
            : "Sign in to subscribe"
          : plan === "free"
            ? "Open KAIROS"
            : `Choose ${descriptor.name}`}
        <ArrowRight size={16} strokeWidth={2} aria-hidden />
      </Link>
    </div>
  );
}
