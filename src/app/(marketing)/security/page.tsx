import { getTranslations } from "next-intl/server";

import {
  MarketingSection,
  MarketingShell,
} from "~/components/marketing/MarketingShell";
import { currentAuthor } from "~/content/author";
import { SESSION_MAX_AGE_DAYS } from "~/content/legal/privacy";
import {
  NOTE_KEY_ITERATIONS,
  SIGN_IN_ATTEMPTS,
  SIGN_IN_WINDOW_MINUTES,
} from "~/content/security";

export async function generateMetadata() {
  const t = await getTranslations("securityPage");
  return { title: t("metaTitle"), description: t("lead") };
}

/**
 * What the code does to protect accounts and content. Every number comes from
 * `~/content/security` or the privacy policy's session constant, which tests
 * check against the modules that enforce them.
 */
export default async function SecurityPage() {
  const t = await getTranslations("securityPage");
  const { email } = currentAuthor();
  const iterations = new Intl.NumberFormat("en")
    .format(NOTE_KEY_ITERATIONS)
    .replace(/,/g, "\u00a0");

  return (
    <MarketingShell
      eyebrow={t("eyebrow")}
      title={t("title")}
      lead={<p>{t("lead")}</p>}
    >
      <MarketingSection id="passwords" title={t("passwordsHeading")}>
        <p>{t("passwordsBody")}</p>
      </MarketingSection>
      <MarketingSection id="sign-in" title={t("signInHeading")}>
        <p>
          {t("signInBody", {
            attempts: SIGN_IN_ATTEMPTS,
            minutes: SIGN_IN_WINDOW_MINUTES,
          })}
        </p>
      </MarketingSection>
      <MarketingSection id="sessions" title={t("sessionsHeading")}>
        <p>{t("sessionsBody", { days: SESSION_MAX_AGE_DAYS })}</p>
      </MarketingSection>
      <MarketingSection id="notes" title={t("notesHeading")}>
        <p>{t("notesBody", { iterations })}</p>
      </MarketingSection>
      <MarketingSection id="permissions" title={t("permissionsHeading")}>
        <p>{t("permissionsBody")}</p>
      </MarketingSection>
      <MarketingSection id="ai" title={t("aiHeading")}>
        <p>{t("aiBody")}</p>
      </MarketingSection>
      <MarketingSection id="browser" title={t("browserHeading")}>
        <p>{t("browserBody")}</p>
      </MarketingSection>
      <MarketingSection id="report" title={t("reportHeading")}>
        {email ? (
          <p>
            {t.rich("reportBody", {
              email,
              link: (chunks) => (
                <a
                  href={`mailto:${email}`}
                  className="k-nav text-fg-primary underline underline-offset-4"
                >
                  {chunks}
                </a>
              ),
            })}
          </p>
        ) : (
          <p>{t("reportUnset")}</p>
        )}
      </MarketingSection>
    </MarketingShell>
  );
}
