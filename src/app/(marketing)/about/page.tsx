import Link from "next/link";
import { getTranslations } from "next-intl/server";

import {
  MarketingSection,
  MarketingShell,
} from "~/components/marketing/MarketingShell";
import {
  currentAiSetup,
  type AiProcessor,
  type AiSetup,
} from "~/content/aiSetup";
import {
  currentAuthor,
  currentRepositoryUrl,
  type AuthorInfo,
} from "~/content/author";
import {
  ASSETS,
  COMPONENTS,
  LITERATURE,
  licenseLabel,
} from "~/content/sources";
import { AGENTS } from "~/server/llm/agents/registry";
import { UNDO_WINDOW_MS } from "~/server/llm/undo";

export async function generateMetadata() {
  const t = await getTranslations("aboutPage");
  return { title: t("metaTitle"), description: t("lead") };
}

/**
 * About KAIROS: the project, its author, how the AI is put together, and what
 * it is built from.
 *
 * The assignment asks the application to carry "information about the author
 * and the sources used". The author comes from `NEXT_PUBLIC_AUTHOR_*` (nothing
 * personal is written into the public repository); the models from the same
 * configuration the model client resolves; the libraries and literature from
 * `~/content/sources`, which a test checks against package.json and the
 * installed packages.
 */
export default async function AboutPage() {
  const t = await getTranslations("aboutPage");
  const author = currentAuthor();
  const repository = currentRepositoryUrl();
  const ai = currentAiSetup();

  const conversational = AGENTS.filter(
    (a) => a.kind === "conversational",
  ).length;
  const scheduled = AGENTS.filter((a) => a.kind === "scheduled").length;

  return (
    <MarketingShell
      eyebrow={t("eyebrow")}
      title={t("title")}
      lead={<p>{t("lead")}</p>}
    >
      <MarketingSection id="project" title={t("projectHeading")}>
        <p>{t("projectBody")}</p>
        <Facts
          rows={[
            [t("topicLabel"), t("topic")],
            [t("professionLabel"), t("profession")],
            [t("specialtyLabel"), t("specialty")],
          ]}
        />
      </MarketingSection>

      <MarketingSection id="author" title={t("authorHeading")}>
        <AuthorBlock author={author} repository={repository} t={t} />
      </MarketingSection>

      <MarketingSection id="ai" title={t("aiHeading")}>
        <p>
          {t("aiBody", {
            conversational,
            scheduled,
            undoMinutes: UNDO_WINDOW_MS / 60_000,
          })}
        </p>
        <p>
          {t("evaluationBody")}{" "}
          <Link
            href="/about/evaluation"
            className="k-nav text-fg-primary underline underline-offset-4"
          >
            {t("evaluationLink")}
          </Link>
        </p>
      </MarketingSection>

      <MarketingSection id="models" title={t("modelsHeading")}>
        <ModelsBlock ai={ai} t={t} />
      </MarketingSection>

      <MarketingSection id="components" title={t("componentsHeading")}>
        <p>{t("componentsIntro")}</p>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] border-collapse text-left text-[15px]">
            <thead>
              <tr className="border-border-light text-fg-tertiary border-b font-mono text-[11px] tracking-[0.14em] uppercase">
                <th scope="col" className="py-2 pr-4 font-normal">
                  {t("colComponent")}
                </th>
                <th scope="col" className="py-2 pr-4 font-normal">
                  {t("colLicense")}
                </th>
                <th scope="col" className="py-2 font-normal">
                  {t("colUse")}
                </th>
              </tr>
            </thead>
            <tbody>
              {COMPONENTS.map((c) => (
                <tr
                  key={c.id}
                  className="border-border-light border-b align-top"
                >
                  <td className="text-fg-primary py-2 pr-4 font-mono text-[13px]">
                    {c.packages.join(", ")}
                  </td>
                  <td className="py-2 pr-4 whitespace-nowrap">
                    {c.licenseUrl ? (
                      <a
                        href={c.licenseUrl}
                        className="k-nav text-fg-primary"
                        rel="noreferrer"
                      >
                        {licenseLabel(c)}
                      </a>
                    ) : (
                      licenseLabel(c)
                    )}
                  </td>
                  <td className="py-2">{t(`components.${c.id}`)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </MarketingSection>

      <MarketingSection id="assets" title={t("assetsHeading")}>
        <ul className="flex flex-col gap-3">
          {ASSETS.map((a) => (
            <li key={a.id}>
              <span className="text-fg-primary">{a.name}</span> —{" "}
              <a
                href={a.url}
                className="k-nav text-fg-primary"
                rel="noreferrer"
              >
                {a.license}
              </a>
              . {t(`assets.${a.id}`)}
            </li>
          ))}
        </ul>
      </MarketingSection>

      <MarketingSection id="literature" title={t("literatureHeading")}>
        <p>{t("literatureIntro")}</p>
        <ol className="flex list-decimal flex-col gap-3 pl-6">
          {LITERATURE.map((l) => (
            <li key={l.id}>
              <span className="text-fg-primary">{l.citation}</span>
              <br />
              <span className="text-[15px]">{t(`literature.${l.id}`)}</span>
            </li>
          ))}
        </ol>
      </MarketingSection>
    </MarketingShell>
  );
}

type T = Awaited<ReturnType<typeof getTranslations<"aboutPage">>>;

function Facts({ rows }: { rows: [string, React.ReactNode][] }) {
  return (
    <dl className="grid grid-cols-1 gap-x-8 gap-y-3 sm:grid-cols-[200px_minmax(0,1fr)]">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-fg-tertiary font-mono text-[11px] tracking-[0.14em] uppercase sm:pt-1.5">
            {label}
          </dt>
          <dd className="text-fg-primary">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function AuthorBlock({
  author,
  repository,
  t,
}: {
  author: AuthorInfo;
  repository: string | null;
  t: T;
}) {
  const rows: [string, React.ReactNode][] = [];
  if (author.name) rows.push([t("authorNameLabel"), author.name]);
  if (author.school) rows.push([t("schoolLabel"), author.school]);
  if (author.supervisor) rows.push([t("supervisorLabel"), author.supervisor]);
  if (author.email) {
    rows.push([
      t("contactLabel"),
      <a
        key="email"
        href={`mailto:${author.email}`}
        className="k-nav text-fg-primary"
      >
        {author.email}
      </a>,
    ]);
  }
  if (repository) {
    rows.push([
      t("repositoryLabel"),
      <a
        key="repo"
        href={repository}
        className="k-nav text-fg-primary"
        rel="noreferrer"
      >
        {repository}
      </a>,
    ]);
  }

  return (
    <>
      {author.name ? null : <p>{t("authorUnset")}</p>}
      {rows.length > 0 ? <Facts rows={rows} /> : null}
    </>
  );
}

function processorLabel(p: AiProcessor): string {
  return p.service ? `${p.name} (${p.service})` : p.name;
}

function ModelsBlock({ ai, t }: { ai: AiSetup; t: T }) {
  if (!ai.chat) {
    return <p>{ai.unreadable ? t("modelsUnreadable") : t("modelsNone")}</p>;
  }

  const [main, fallback] = ai.chat.models;
  const rows: [string, React.ReactNode][] = [
    [
      t("modelsProvider"),
      <>
        {processorLabel(ai.chat.processor)}
        {ai.chat.processor.termsUrl ? (
          <>
            {" · "}
            <a
              href={ai.chat.processor.termsUrl}
              className="k-nav text-fg-primary"
              rel="noreferrer"
            >
              {t("modelsTerms")}
            </a>
          </>
        ) : null}
      </>,
    ],
  ];
  if (main) rows.push([t("modelsChat"), <code key="main">{main}</code>]);
  if (fallback)
    rows.push([t("modelsFallback"), <code key="fallback">{fallback}</code>]);
  if (ai.chat.fastModel && ai.chat.fastModel !== main) {
    rows.push([t("modelsFast"), <code key="fast">{ai.chat.fastModel}</code>]);
  }
  if (ai.backup) {
    rows.push([
      t("modelsBackup"),
      <>
        {processorLabel(ai.backup.processor)}:{" "}
        <code>{ai.backup.models.join(", ")}</code>
      </>,
    ]);
  }
  if (ai.embeddings) {
    rows.push([
      t("modelsEmbeddings"),
      <>
        <code>{ai.embeddings.model}</code>
        {ai.embeddings.processor.host !== ai.chat.processor.host
          ? ` — ${processorLabel(ai.embeddings.processor)}`
          : null}
      </>,
    ]);
  }

  return (
    <>
      <p>{t("modelsIntro")}</p>
      <Facts rows={rows} />
    </>
  );
}
