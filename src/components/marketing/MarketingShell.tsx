import type { ReactNode } from "react";
import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { ArrowLeft } from "~/components/ui/icons.server";

/**
 * Shell for the public pages that are more than one paragraph and less than a
 * legal document: About, the evaluation results, Contact, Security, Terms.
 *
 * Same frame as `LegalPage` — back link, mono eyebrow, display heading — so the
 * footer's pages read as one site. Server-rendered, no client JavaScript.
 */
export async function MarketingShell({
  eyebrow,
  title,
  lead,
  backHref = "/",
  backLabel,
  wide = false,
  children,
}: {
  eyebrow: string;
  title: string;
  lead?: ReactNode;
  backHref?: string;
  /** Defaults to "Back to home". */
  backLabel?: string;
  /** Room for tables and charts. */
  wide?: boolean;
  children: ReactNode;
}) {
  const t = await getTranslations("staticPages");

  return (
    <main
      id="main-content"
      className="min-h-dvh bg-bg-primary px-6 py-24 text-fg-primary lg:px-12"
    >
      <div className={`mx-auto w-full ${wide ? "max-w-[1040px]" : "max-w-[760px]"}`}>
        <Link
          href={backHref}
          className="k-nav inline-flex items-center gap-2 font-mono text-[11px] uppercase tracking-[0.18em] text-fg-tertiary"
        >
          <ArrowLeft size={14} />
          {backLabel ?? t("backHome")}
        </Link>
        <p className="mt-12 flex items-center gap-3 font-mono text-[11px] uppercase tracking-[0.18em] text-fg-tertiary">
          <span aria-hidden className="h-px w-8 bg-accent-primary" />
          {eyebrow}
        </p>
        <h1 className="mt-5 font-display text-[clamp(2.5rem,6vw,4rem)] leading-[1.05] font-normal tracking-[-0.02em]">
          {title}
        </h1>
        {lead ? (
          <div className="mt-6 max-w-[64ch] text-[19px] leading-[1.7] text-fg-secondary">{lead}</div>
        ) : null}
        <div className="my-10 h-px bg-border-light" />
        <div className="flex flex-col gap-14">{children}</div>
      </div>
    </main>
  );
}

/** One titled block of a marketing page. */
export function MarketingSection({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="scroll-mt-24">
      <h2
        id={`${id}-title`}
        className="font-display text-[26px] leading-[1.25] font-normal text-fg-primary"
      >
        {title}
      </h2>
      <div className="mt-5 flex flex-col gap-4 text-[17px] leading-[1.7] text-fg-secondary">
        {children}
      </div>
    </section>
  );
}
