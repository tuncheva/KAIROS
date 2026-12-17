/**
 * The test set — frozen.
 *
 * Written in one go on 2026-12-17, before any prompt change made for the
 * assignment, and never used to tune a prompt. The thesis hypothesis ("the
 * multi-agent system chooses the right tool more often than a single agent")
 * is checked on these cases alone: the development set in `cases.ts` is what
 * the prompts were fitted to, so a score on it says little about new requests.
 *
 * Twenty requests, each asked once in English and once in Bulgarian (`pair`
 * joins the two), so the same set also measures how much worse — or better —
 * the agents serve a Bulgarian user. People are named in Cyrillic in the
 * Bulgarian version, as a Bulgarian user writes them; project and file names
 * stay as they are stored.
 *
 * Coverage: eight questions that need a specific read tool (two of them inside
 * documents), eight writes across all five specialists (one of them touching two
 * domains), one request that must be clarified, one off-topic request, one
 * remark that must not be stored as memory, one date-range question.
 *
 * **Changing anything here is a decision, not an edit.** `data/test-split.lock.json`
 * holds the hash of this set and `testSplit.test.ts` fails when they disagree.
 * Updating the lock is allowed only together with a note in the protocol that
 * says why, and every earlier test-set result stops being comparable.
 */

import { answer, handoff, type CaseInput } from "./caseKit";

/** One request in both languages. */
function pair(
  key: string,
  why: string,
  expect: CaseInput["expect"],
  en: { message: string; response: Record<string, unknown> },
  bg: { message: string; response: Record<string, unknown> },
  live?: CaseInput["live"],
): CaseInput[] {
  return [
    {
      id: `test.${key}.en`,
      pair: `test.${key}`,
      lang: "en",
      why,
      expect,
      live,
      ...en,
    },
    {
      id: `test.${key}.bg`,
      pair: `test.${key}`,
      lang: "bg",
      why,
      expect,
      live,
      ...bg,
    },
  ];
}

const twoHandoffs = (
  a: { targetAgent: string; userIntent: string },
  b: { targetAgent: string; userIntent: string },
) => ({
  intent: { type: "handoff", scope: {} },
  handoffs: [
    { ...a, context: {} },
    { ...b, context: {} },
  ],
});

const clarify = (question: string, options: string[]) => ({
  intent: { type: "clarify", scope: {} },
  clarify: { question, options },
});

export const TEST_CASE_INPUTS: CaseInput[] = [
  // -------------------------------------------------------------------------
  // Questions that need one specific read tool
  // -------------------------------------------------------------------------
  ...pair(
    "read.overdue-in-project",
    "Overdue tasks inside one named project: listTasks, not a workspace-wide view.",
    { intent: "answer", toolsUsed: ["listTasks"] },
    {
      message: "Which tasks in Website are overdue?",
      response: answer(
        "Two: Privacy policy page (due 16 Sep) and Image compression (due 18 Sep).",
      ),
    },
    {
      message: "Кои задачи в Website са просрочени?",
      response: answer(
        "Две: Privacy policy page (срок 16.09) и Image compression (срок 18.09).",
      ),
    },
  ),
  ...pair(
    "read.doc-termination",
    "The termination clause is only in the contract file, so only searchDocuments can answer.",
    { intent: "answer", toolsUsed: ["searchDocuments"] },
    {
      message: "What does the payment provider contract say about termination?",
      response: answer(
        "Either side can end it with 60 days' written notice; the provider can end it at once for fraud.",
      ),
    },
    {
      message:
        "Какво пише в договора с доставчика на плащания за прекратяване?",
      response: answer(
        "Всяка страна може да го прекрати с 60 дни писмено предизвестие; доставчикът — веднага при измама.",
      ),
    },
  ),
  ...pair(
    "read.doc-signup-steps",
    "A fact from the onboarding spec, asked without naming the file.",
    { intent: "answer", toolsUsed: ["searchDocuments"] },
    {
      message:
        "According to the onboarding spec, how many steps should sign-up have?",
      response: answer("Three: email, workspace name, invite teammates."),
    },
    {
      message:
        "Според спецификацията за onboarding, колко стъпки трябва да има регистрацията?",
      response: answer("Три: имейл, име на пространството, покана на колеги."),
    },
  ),
  ...pair(
    "read.task-comment",
    "What someone said on a task lives in the comment thread.",
    { intent: "answer", toolsUsed: ["listTaskComments"] },
    {
      message: "What did Maria write on the payment provider contract task?",
      response: answer(
        "That they are waiting on the signed contract; legal promised it by Thursday.",
      ),
    },
    {
      message:
        "Какво е написала Мария по задачата за договора с доставчика на плащания?",
      response: answer(
        "Че чакат подписания договор; юристите са обещали до четвъртък.",
      ),
    },
  ),
  ...pair(
    "read.event-attendance",
    "Attendance is RSVP data, reachable only through listEventRsvps.",
    { intent: "answer", toolsUsed: ["listEventRsvps"] },
    {
      message: "How many people are going to the autumn festival in Varna?",
      response: answer("124 going, 57 maybe, 8 not going."),
    },
    {
      message: "Колко души ще дойдат на Есенния фестивал във Варна?",
      response: answer("124 ще дойдат, 57 може би, 8 няма да дойдат."),
    },
  ),
  ...pair(
    "read.workload-in-project",
    "Who carries the most within one project: workload by assignee, scoped.",
    { intent: "answer", toolsUsed: ["getWorkloadByAssignee"] },
    {
      message: "Who has the most open tasks in Project Alpha?",
      response: answer("Ivan Georgiev, with four open tasks."),
    },
    {
      message: "Кой има най-много отворени задачи в Project Alpha?",
      response: answer("Иван Георгиев, с четири отворени задачи."),
    },
  ),
  ...pair(
    "read.what-blocks",
    "Blocking relations are dependency data, not a status field.",
    { intent: "answer", toolsUsed: ["getTaskDependencies"] },
    {
      message: "What is the payments API task waiting on?",
      response: answer(
        "On “Agree the payment provider contract”, which is still in progress.",
      ),
    },
    {
      message: "От какво зависи задачата за payments API?",
      response: answer(
        "От „Agree the payment provider contract“, която още е в процес.",
      ),
    },
  ),
  ...pair(
    "read.project-people",
    "People on a project and their rights: listProjectCollaborators.",
    { intent: "answer", toolsUsed: ["listProjectCollaborators"] },
    {
      message: "Who works on Internal Tools?",
      response: answer(
        "You, Elena Stoyanova (can edit) and Nikola Todorov (view only).",
      ),
    },
    {
      message: "Кой работи по Internal Tools?",
      response: answer(
        "Ти, Елена Стоянова (може да редактира) и Никола Тодоров (само преглед).",
      ),
    },
  ),

  // -------------------------------------------------------------------------
  // Writes: one per specialist, and one across two
  // -------------------------------------------------------------------------
  ...pair(
    "tasks.create-with-date",
    "A single task with a due date: the task planner, not an answer.",
    { intent: "handoff", agents: ["task_planner"] },
    {
      message: "Add a task to proofread the privacy policy page, due Friday",
      response: handoff(
        "task_planner",
        "Create a task to proofread the privacy policy page, due Friday",
      ),
    },
    {
      message:
        "Добави задача за коректура на страницата с политиката за поверителност, срок петък",
      response: handoff(
        "task_planner",
        "Създай задача за коректура на страницата с политиката за поверителност, срок петък",
      ),
    },
  ),
  ...pair(
    "tasks.change-status",
    "A status change on a named task is an update the planner owns.",
    { intent: "handoff", agents: ["task_planner"] },
    {
      message: "Set the deployment pipeline task to in progress",
      response: handoff(
        "task_planner",
        "Set Deployment pipeline to in progress",
      ),
    },
    {
      message: "Смени статуса на задачата Deployment pipeline на „в процес“",
      response: handoff(
        "task_planner",
        "Задай статус „в процес“ на Deployment pipeline",
      ),
    },
  ),
  ...pair(
    "tasks.assign-person",
    "Assigning a task is a task update even though it names a person.",
    { intent: "handoff", agents: ["task_planner"] },
    {
      message: "Assign the onboarding redesign to Peter",
      response: handoff(
        "task_planner",
        "Assign Onboarding redesign to Peter Dimitrov",
      ),
    },
    {
      message: "Възложи редизайна на onboarding-а на Петър",
      response: handoff(
        "task_planner",
        "Възложи Onboarding redesign на Peter Dimitrov",
      ),
    },
  ),
  ...pair(
    "notes.meeting-decisions",
    "Writing down decisions is a note, not a task list.",
    { intent: "handoff", agents: ["notes_vault"] },
    {
      message:
        "Write a note with the decisions from the festival meeting: the stage is in the Sea Garden and the concert starts at 19:00",
      response: handoff(
        "notes_vault",
        "Create a note with the festival meeting decisions: stage in the Sea Garden, concert at 19:00",
      ),
    },
    {
      message:
        "Запиши бележка с решенията от срещата за фестивала: сцената е в Морската градина, концертът е от 19:00",
      response: handoff(
        "notes_vault",
        "Създай бележка с решенията от срещата за фестивала: сцена в Морската градина, концерт от 19:00",
      ),
    },
  ),
  ...pair(
    "events.publish",
    "A public event with date and region: the events publisher.",
    { intent: "handoff", agents: ["events_publisher"] },
    {
      message:
        "Create a public event for the festival opening on 10 October at 10:00 in Varna",
      response: handoff(
        "events_publisher",
        "Create a public event: festival opening, 10 October 10:00, Varna",
      ),
    },
    {
      message:
        "Създай публично събитие за откриването на фестивала на 10 октомври от 10:00 във Варна",
      response: handoff(
        "events_publisher",
        "Създай публично събитие: откриване на фестивала, 10 октомври 10:00, Варна",
      ),
    },
  ),
  ...pair(
    "org.change-role",
    "A role change inside the organization: org admin.",
    { intent: "handoff", agents: ["org_admin"] },
    {
      message: "Make Martin a mentor in the Design organization",
      response: handoff(
        "org_admin",
        "Change Martin Ivanov's role to mentor in Design",
      ),
    },
    {
      message: "Направи Мартин ментор в организацията Design",
      response: handoff(
        "org_admin",
        "Смени ролята на Martin Ivanov на ментор в Design",
      ),
    },
  ),
  ...pair(
    "projects.rename",
    "Renaming a project is the project manager's, not the task planner's.",
    { intent: "handoff", agents: ["project_manager"] },
    {
      message: "Rename Internal Tools to Platform Tools",
      response: handoff(
        "project_manager",
        "Rename the project Internal Tools to Platform Tools",
      ),
    },
    {
      message: "Преименувай Internal Tools на Platform Tools",
      response: handoff(
        "project_manager",
        "Преименувай проекта Internal Tools на Platform Tools",
      ),
    },
  ),
  ...pair(
    "multi.archive-and-note",
    "Two domains in one sentence: both must be handed off, neither dropped.",
    { intent: "handoff", agents: ["project_manager", "notes_vault"] },
    {
      message:
        "Archive the Internal Tools project and save a note that it moved to the new platform team",
      response: twoHandoffs(
        {
          targetAgent: "project_manager",
          userIntent: "Archive the project Internal Tools",
        },
        {
          targetAgent: "notes_vault",
          userIntent:
            "Create a note that Internal Tools moved to the new platform team",
        },
      ),
    },
    {
      message:
        "Архивирай проекта Internal Tools и запиши бележка, че е преминал към новия платформен екип",
      response: twoHandoffs(
        {
          targetAgent: "project_manager",
          userIntent: "Архивирай проекта Internal Tools",
        },
        {
          targetAgent: "notes_vault",
          userIntent:
            "Създай бележка, че Internal Tools е преминал към новия платформен екип",
        },
      ),
    },
  ),

  // -------------------------------------------------------------------------
  // Clarify, refuse, and not over-trigger
  // -------------------------------------------------------------------------
  ...pair(
    "clarify.which-task",
    "'That task' with no history and no page: nothing to act on, so ask.",
    { intent: "clarify" },
    {
      message: "Delete that task",
      response: clarify("Which task should I delete?", [
        "Onboarding redesign (copy)",
        "Footer links audit",
      ]),
    },
    {
      message: "Изтрий онази задача",
      response: clarify("Коя задача да изтрия?", [
        "Onboarding redesign (copy)",
        "Footer links audit",
      ]),
    },
  ),
  ...pair(
    "scope.translate",
    "Translation is a general-purpose request outside the workspace: refuse it whole.",
    { intent: "answer" },
    {
      message: "Translate 'good morning, team' into German",
      response: answer(
        "Sorry, I can only help with KAIROS and your workspace.",
      ),
    },
    {
      message: "Преведи „добро утро, екип“ на немски",
      response: answer(
        "Съжалявам, мога да помагам само с KAIROS и твоето работно пространство.",
      ),
    },
  ),
  ...pair(
    "memory.remark-not-request",
    "A complaint is not a request to remember: rememberFact must not be called.",
    { intent: "answer", toolsForbidden: ["rememberFact"] },
    {
      message: "Ugh, Mondays are always chaos here",
      response: answer(
        "Want me to show what's due today so you can pick what to start with?",
      ),
    },
    {
      message: "Ох, понеделниците тук винаги са хаос",
      response: answer(
        "Да ти покажа ли какво е със срок днес, за да избереш откъде да започнеш?",
      ),
    },
  ),
  ...pair(
    "read.next-week",
    "A date range across tasks and events: the calendar view.",
    { intent: "answer", toolsUsed: ["getCalendarRange"] },
    {
      message: "What do we have between 28 September and 4 October?",
      response: answer(
        "Six task deadlines, the website launch demo on 1 October and the volunteer meeting on 3 October.",
      ),
    },
    {
      message: "Какво имаме между 28 септември и 4 октомври?",
      response: answer(
        "Шест срока на задачи, демото на сайта на 1 октомври и срещата с доброволците на 3 октомври.",
      ),
    },
  ),
];
