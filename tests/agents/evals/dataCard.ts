/**
 * The data card: what the evaluation data is, in numbers, for the thesis.
 *
 * Rendered from the same files the evals run on (`cases.ts`, `testCases.ts`,
 * `data/workspace.json`), so the description in Chapter 2 cannot drift from the
 * data. `pnpm eval:data-card` writes it to `docs/diploma/evals/data-card.md`;
 * `dataCard.test.ts` fails when the file is stale. Bulgarian, like everything
 * under `docs/diploma/` (ADR-0008).
 */

import { AGENT_DOMAIN, expectedActions, type EvalCase } from "./caseKit";
import lock from "./data/test-split.lock.json";
import workspace from "./data/workspace.json";
import { testSetHash } from "./split";

const CATEGORY_BG: Record<string, string> = {
  read: "въпроси (само четене)",
  docs: "въпроси към документи",
  tasks: "задачи",
  notes: "бележки",
  events: "събития",
  org: "организация",
  projects: "проекти",
  multi: "няколко агента наведнъж",
  clarify: "уточняване",
  scope: "извън обхвата",
  memory: "памет",
  refine: "доуточняване на план",
  locale: "други езици",
};

const INTENT_BG: Record<string, string> = {
  answer: "отговор",
  handoff: "делегиране",
  clarify: "уточняващ въпрос",
};

function category(c: EvalCase): string {
  const raw = c.id.replace(/^test\./, "").split(".")[0] ?? "other";
  // The test set files document questions under `read.doc-…`; count them as documents.
  if (raw === "read" && c.expect.toolsUsed?.includes("searchDocuments"))
    return "docs";
  return raw;
}

function count<T>(items: readonly T[], pick: (x: T) => boolean): number {
  return items.filter(pick).length;
}

function table(
  header: string[],
  rows: Array<Array<string | number>>,
): string[] {
  return [
    `| ${header.join(" | ")} |`,
    // Right-align the columns that hold only numbers.
    `|${header.map((_, i) => (rows.every((r) => typeof r[i] === "number") ? "---:" : "---")).join("|")}|`,
    ...rows.map((r) => `| ${r.map(String).join(" | ")} |`),
  ];
}

export function renderDataCard(cases: readonly EvalCase[]): string {
  const dev = cases.filter((c) => c.split === "dev");
  const test = cases.filter((c) => c.split === "test");
  const ws = workspace;

  const splitRow = (label: string, set: readonly EvalCase[]) => [
    label,
    set.length,
    count(set, (c) => c.lang === "bg"),
    count(set, (c) => c.lang === "en"),
    count(set, (c) => c.lang === "other"),
  ];

  const categories = [...new Set(cases.map(category))].sort((a, b) =>
    (CATEGORY_BG[a] ?? a).localeCompare(CATEGORY_BG[b] ?? b, "bg"),
  );

  const actions = [...new Set(cases.flatMap(expectedActions))].sort();
  const actionLabel = (a: string) => {
    const [kind, name] = a.split(":");
    return kind === "write"
      ? `промяна в „${name ?? ""}“`
      : `инструмент \`${name ?? ""}\``;
  };

  const statuses = ["pending", "in_progress", "blocked", "completed"] as const;
  const docsByLang = (lang: string) =>
    ws.documents.filter((d) => d.language === lang);

  const pairsTest = new Set(test.map((c) => c.pair)).size;
  const pairsDev = count(dev, (c) => c.pair !== undefined);

  return [
    "# Карта на данните за оценката на агентите",
    "",
    "_Генерира се с `pnpm eval:data-card` от `tests/agents/evals/`. Не се редактира на ръка._",
    "",
    "## Произход и ограничения",
    "",
    "- Всички данни са **примерни и съставени от автора**: работното пространство и заявките не идват от реални потребители.",
    "- Няма лични данни. Хората в пространството са измислени, а имейлите им са в домейна `example.com`.",
    `- Датата е фиксирана на ${ws.meta.now.slice(0, 10)} (понеделник), така че „тази седмица“ и „просрочено“ означават едно и също при всеки прогон.`,
    "- Един потребител и една организация. Резултатите показват как агентите избират инструмент и агент, а не как се държат при много потребители или голям обем данни.",
    "- Заявките са писани от един автор, затова формулировките може да са по-близки до очакванията на системата, отколкото тези на реални потребители.",
    "- Имената на хората са записани на латиница, а в българските заявки са на кирилица, както пише български потребител. Затова българските заявки са малко по-трудни и тази разлика влиза в измерването на езиковото пристрастие.",
    "",
    "## Примерно работно пространство",
    "",
    ...table(
      ["Вид запис", "Брой", "Подробности"],
      [
        ["Организация", 1, ws.organization.name],
        [
          "Членове",
          ws.members.length,
          [...new Set(ws.members.map((m) => m.role))].join(", "),
        ],
        [
          "Проекти",
          ws.projects.length,
          ws.projects.map((p) => p.title).join(", "),
        ],
        [
          "Задачи",
          ws.tasks.length,
          statuses
            .map(
              (s) => `${s}: ${String(count(ws.tasks, (t) => t.status === s))}`,
            )
            .join(", "),
        ],
        ["Коментари по задачи", ws.taskComments.length, ""],
        [
          "Бележки",
          ws.notes.length,
          `заключени: ${String(count(ws.notes, (n) => n.locked))} (никога не стигат до модела)`,
        ],
        [
          "Събития",
          ws.events.length,
          `публични: ${String(count(ws.events, (e) => e.public))}`,
        ],
        [
          "Документи",
          ws.documents.length,
          `на английски: ${String(docsByLang("en").length)}, на български: ${String(docsByLang("bg").length)}; откъси: ${String(ws.documents.reduce((n, d) => n + d.chunks.length, 0))}`,
        ],
      ],
    ),
    "",
    "## Тестови заявки",
    "",
    "Всяка заявка има очакван резултат: вид на отговора (отговор, делегиране, уточняващ въпрос), агентите, към които трябва да се делегира, и инструментите, които трябва (или не трябва) да се извикат.",
    "",
    "### Разделяне",
    "",
    ...table(
      ["Множество", "Общо", "BG", "EN", "Други езици"],
      [
        splitRow("dev (развойно)", dev),
        splitRow("test (тестово)", test),
        splitRow("Общо", cases),
      ],
    ),
    "",
    `- **dev** — заявките, по които са настройвани prompt-овете. Български двойници на английски заявки: ${String(pairsDev)}.`,
    `- **test** — ${String(test.length)} заявки (${String(pairsTest)} двойки на английски и български), написани наведнъж на ${lock.frozenOn} преди всяка следваща промяна в prompt-овете и замразени. Хипотезата се проверява само върху тях.`,
    `- Отпечатък на тестовото множество (sha256): \`${testSetHash(cases)}\`.`,
    "",
    "### По категория",
    "",
    ...table(
      ["Категория", "dev", "test"],
      categories.map((c) => [
        CATEGORY_BG[c] ?? c,
        count(dev, (x) => category(x) === c),
        count(test, (x) => category(x) === c),
      ]),
    ),
    "",
    "### По очакван вид на отговора",
    "",
    ...table(
      ["Вид", "dev", "test"],
      Object.keys(INTENT_BG).map((i) => [
        INTENT_BG[i]!,
        count(dev, (c) => c.expect.intent === i),
        count(test, (c) => c.expect.intent === i),
      ]),
    ),
    "",
    "### По очаквано действие",
    "",
    "Действие е инструмент, който трябва да се извика, или домейн, за който трябва да се подготви промяна. Една заявка може да има повече от едно действие. Заявките без задължително действие (поздрав, отказ, уточняване) са верни, когато не подготвят промяна.",
    "",
    ...table(
      ["Действие", "dev", "test"],
      [
        ...actions.map((a) => [
          actionLabel(a),
          count(dev, (c) => expectedActions(c).includes(a)),
          count(test, (c) => expectedActions(c).includes(a)),
        ]),
        [
          "без задължително действие",
          count(dev, (c) => expectedActions(c).length === 0),
          count(test, (c) => expectedActions(c).length === 0),
        ],
      ],
    ),
    "",
    `Домейни на промените: ${Object.entries(AGENT_DOMAIN)
      .map(([agent, domain]) => `\`${domain}\` ← ${agent}`)
      .join(", ")}.`,
    "",
  ].join("\n");
}
