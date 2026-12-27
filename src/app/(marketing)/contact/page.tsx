import Link from "next/link";
import { getTranslations } from "next-intl/server";

import {
  MarketingSection,
  MarketingShell,
} from "~/components/marketing/MarketingShell";
import { currentAuthor, currentRepositoryUrl } from "~/content/author";

export async function generateMetadata() {
  const t = await getTranslations("contactPage");
  return { title: t("metaTitle"), description: t("lead") };
}

/**
 * How to reach whoever runs this installation. The address and the repository
 * come from `NEXT_PUBLIC_AUTHOR_*`; unset, the page says so instead of
 * pointing somewhere that does not exist.
 */
export default async function ContactPage() {
  const t = await getTranslations("contactPage");
  const { email } = currentAuthor();
  const repository = currentRepositoryUrl();
  const linkClass = "k-nav text-fg-primary underline underline-offset-4";

  return (
    <MarketingShell
      eyebrow={t("eyebrow")}
      title={t("title")}
      lead={<p>{t("lead")}</p>}
    >
      <MarketingSection id="email" title={t("emailHeading")}>
        {email ? (
          <p>
            {t.rich("emailBody", {
              email,
              link: (chunks) => (
                <a href={`mailto:${email}`} className={linkClass}>
                  {chunks}
                </a>
              ),
            })}
          </p>
        ) : (
          <p>{t("emailUnset")}</p>
        )}
        <p>
          {t("privacyBody")}{" "}
          <Link href="/privacy" className={linkClass}>
            {t("privacyLink")}
          </Link>
          .
        </p>
      </MarketingSection>
      {repository ? (
        <MarketingSection id="repository" title={t("repositoryHeading")}>
          <p>
            {t("repositoryBody")}{" "}
            <a href={repository} className={linkClass} rel="noreferrer">
              {repository}
            </a>
          </p>
        </MarketingSection>
      ) : null}
    </MarketingShell>
  );
}
