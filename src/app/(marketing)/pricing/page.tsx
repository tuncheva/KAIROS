import Link from "next/link";

import { AssistantIllustration } from "~/components/marketing/AssistantIllustration";
import { PlanComparison } from "~/components/marketing/PlanComparison";
import { PricingTable } from "~/components/marketing/PricingTable";
import { ArrowLeft } from "~/components/ui/icons.server";
import { auth } from "~/server/auth";

export const metadata = {
  title: "Pricing · KAIROS",
  description:
    "Free gives you the whole assistant when you ask. Pro makes it work while you do not.",
};

/**
 * The public pricing page.
 *
 * Not built on `StaticPage`, which is a shell for single-paragraph stubs. This
 * one has three columns and a live price toggle.
 *
 * The session is read here so the table can point its buttons somewhere that
 * works: a signed-out visitor needs sign-in, a signed-in one needs the billing
 * screen. That is the only reason this is a server component — the prices
 * themselves are static, and deliberately not personalised.
 */
export default async function PricingPage() {
  const session = await auth();

  return (
    <main
      id="main-content"
      className="min-h-dvh bg-bg-primary px-6 py-24 text-fg-primary lg:px-12"
    >
      <div className="mx-auto w-full max-w-[1120px]">
        <Link
          href="/"
          className="k-nav inline-flex items-center gap-2 font-mono text-[11px] uppercase tracking-[0.18em] text-fg-tertiary"
        >
          <ArrowLeft size={14} />
          Back home
        </Link>

        {/* Text left, illustration right from `lg` up. Below that there is
            no room beside the headline, and the drawing would only push the
            prices further down, so it is left out. */}
        <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_360px] lg:items-end lg:gap-16">
          <div>
            {/* Mono eyebrow led by a short accent rule: the landing's section
                marker, so the page reads as part of the same site. */}
            <p className="mt-14 flex items-center gap-3 font-mono text-[11px] uppercase tracking-[0.18em] text-fg-tertiary">
              <span aria-hidden className="h-px w-8 bg-accent-primary" />
              Pricing
            </p>

            <h1 className="mt-5 max-w-[18ch] font-display text-[clamp(2.5rem,6vw,4rem)] leading-[1.05] font-normal tracking-[-0.02em]">
              Sell anticipation, not allowance
            </h1>

            <p className="mt-6 max-w-[62ch] text-[19px] leading-[1.7] text-fg-secondary">
              Five agents answer when you speak to them, and every plan includes all
              of them. Two more — the Daily Brief and the Risk Radar — run on a
              schedule with no one in the loop. That is the line: Free gives you the
              whole tool, paid plans give you the thing that works while you sleep.
            </p>
          </div>
          <AssistantIllustration className="mb-2 hidden w-full lg:block" />
        </div>

        <div className="my-12 h-px bg-border-light" />

        <PricingTable signedIn={Boolean(session?.user)} />

        <PlanComparison />
      </div>
    </main>
  );
}
