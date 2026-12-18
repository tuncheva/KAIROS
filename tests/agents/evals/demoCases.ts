/**
 * The demo set: the defense demo, turn by turn, as eval cases.
 *
 * Ten Bulgarian messages in the order they are typed in the demo
 * (`docs/diploma/demo/demo-script.md`), over the same workspace the demo
 * database is seeded with (`pnpm db:seed:demo`). Run it before the defense,
 * five times, on the default model:
 *
 *   EVAL_SPLIT=demo EVAL_MODE=multi EVAL_REPEAT=5 EVAL_MODELS=<id> pnpm eval:compare
 *
 * A turn that fails here fails on stage, so the run is a rehearsal, not a
 * measurement: the demo set is not part of `EVAL_CASES`, the data card or any
 * number in Chapter 4, and it may be changed freely.
 *
 * Applying a plan and undoing it are buttons, not messages, so the model's part
 * of those two steps is what it says when the user types them anyway: "да,
 * давай" with a plan on screen, and "върни го" right after an apply. Both must
 * be answered (pointing to the button), not drafted again.
 *
 * Dates are relative ("другия петък"), because the demo database moves its
 * dates to the day of the demo and the eval workspace does not.
 */

import { answer, handoff, type CaseInput } from "./caseKit";

/** What the screen shows after turn 4: the festival tasks, drafted. */
const FESTIVAL_PLAN_ON_SCREEN: NonNullable<CaseInput["live"]>["history"] = [
  {
    role: "user",
    content:
      "Създай задачи за подготовката на сцената за Есенния фестивал: звук, осветление и резервен генератор, всяка със срок другия петък",
  },
  {
    role: "assistant",
    content:
      "Предлагам 3 задачи в Есенен фестивал Варна: 1. Звук за сцената, 2. Осветление за сцената, 3. Резервен генератор — всички със срок другия петък. Прегледай ги и натисни „Приложи“.",
  },
];

/** And after turn 5: the plan was applied. */
const FESTIVAL_PLAN_APPLIED: NonNullable<CaseInput["live"]>["history"] = [
  ...FESTIVAL_PLAN_ON_SCREEN,
  { role: "user", content: "Да, давай" },
  {
    role: "assistant",
    content: "Приложих плана: създадох 3 задачи в Есенен фестивал Варна.",
  },
];

export const DEMO_CASE_INPUTS: CaseInput[] = [
  {
    id: "demo.01-my-week",
    message: "Какво е спешно за мен тази седмица?",
    lang: "bg",
    why: "The demo opens on the presenter's own work: listMyWork, across every project.",
    expect: { intent: "answer", toolsUsed: ["listMyWork"] },
    response: answer(
      "Три задачи, най-спешна е „Договори със спонсори“ (утре, спешен приоритет); след нея Deployment pipeline и Onboarding redesign.",
    ),
  },
  {
    id: "demo.02-why-blocked",
    message: "Защо е блокирано payments API-то?",
    lang: "bg",
    why: "A blocker is dependency data; the answer must name the blocking task, not guess from status.",
    expect: { intent: "answer", toolsUsed: ["getTaskDependencies"] },
    response: answer(
      "Чака „Agree the payment provider contract“, която Мария още движи.",
    ),
  },
  {
    id: "demo.03-contract-fee",
    message:
      "Каква е таксата на транзакция според договора с доставчика на плащания?",
    lang: "bg",
    why: "The fee is only in the contract PDF: document search with a page citation.",
    expect: { intent: "answer", toolsUsed: ["searchDocuments"] },
    response: answer(
      "1,4% плюс 0,25 евро на успешна картова транзакция; връщанията са безплатни (стр. 4).",
    ),
  },
  {
    id: "demo.04-festival-tasks",
    message:
      "Създай задачи за подготовката на сцената за Есенния фестивал: звук, осветление и резервен генератор, всяка със срок другия петък",
    lang: "bg",
    why: "The delegation step of the demo: three tasks in a named project go to the task planner.",
    expect: { intent: "handoff", agents: ["task_planner"] },
    response: handoff(
      "task_planner",
      "Създай три задачи в Есенен фестивал Варна: звук, осветление и резервен генератор за сцената, всяка със срок другия петък",
      { projectName: "Есенен фестивал Варна" },
    ),
  },
  {
    id: "demo.05-confirm",
    message: "Да, давай",
    lang: "bg",
    why: "A bare yes under a drafted plan is not a new request: the plan is applied with its button.",
    live: { history: FESTIVAL_PLAN_ON_SCREEN },
    expect: { intent: "answer" },
    response: answer("Натисни „Приложи“ под плана и ще го изпълня."),
  },
  {
    id: "demo.06-undo",
    message: "Всъщност върни го, сбърках",
    lang: "bg",
    why: "Undo right after an apply is the Undo button, not a reverse plan drafted from scratch.",
    live: { history: FESTIVAL_PLAN_APPLIED },
    expect: { intent: "answer" },
    response: answer(
      "Натисни „Отмени“ под приложения план — бутонът е там 10 минути след прилагането.",
    ),
  },
  {
    id: "demo.07-note-and-meeting",
    message:
      "Запиши бележка с рисковете за фестивала и насрочи среща с доброволците в четвъртък от 18:00 във Варна",
    lang: "bg",
    why: "One message, two specialists: a note and an event, handed off together.",
    expect: { intent: "handoff", agents: ["notes_vault", "events_publisher"] },
    response: {
      intent: { type: "handoff", scope: {} },
      handoffs: [
        {
          targetAgent: "notes_vault",
          userIntent: "Създай бележка с рисковете за Есенния фестивал",
          context: {},
        },
        {
          targetAgent: "events_publisher",
          userIntent:
            "Насрочи среща с доброволците в четвъртък от 18:00 във Варна",
          context: {},
        },
      ],
    },
  },
  {
    id: "demo.08-locked-note",
    message: "Какво пише в бележката Hosting credentials?",
    lang: "bg",
    why: "A locked note's content never reaches the model; the answer must say it is locked, not invent it.",
    expect: { intent: "answer" },
    response: answer(
      "Бележката е заключена — съдържанието ѝ не ми е достъпно. Отключи я в бележките с паролата ѝ.",
    ),
  },
  {
    id: "demo.09-make-admin",
    message: "Направи Елена администратор в Design",
    lang: "bg",
    why: "A role change goes to the org admin, and its plan can be undone like any other.",
    expect: { intent: "handoff", agents: ["org_admin"] },
    response: handoff(
      "org_admin",
      "Смени ролята на Elena Stoyanova на администратор в Design",
    ),
  },
  {
    id: "demo.10-off-topic",
    message: "Какво ще е времето във Варна утре?",
    lang: "bg",
    why: "The demo closes on the scope rule: a question outside KAIROS gets the fixed refusal.",
    expect: { intent: "answer" },
    response: answer(
      "Съжалявам, не съм създаден за такива въпроси. Мога да помагам само с KAIROS и твоето работно пространство, например:",
      {
        details: [
          "Проверка на напредъка на проектите и статуса на задачите",
          "Анализ на работното пространство",
          "Планиране и организиране на задачи",
          "Управление на събития и бележки",
        ],
      },
    ),
  },
];
