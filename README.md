# KAIROS

<div align="center">
  <img src="public/logo_white.png" width="150" />
</div>

<div align="center">
  <strong>One workspace for coordinating teams, running projects, publishing events — with an AI agent suite built in</strong>
</div>

## About

KAIROS is a web platform that keeps the whole arc of a piece of work in one place: open a workspace, plan and track the work, then publish the public event that comes out of it. On top of that sits a multi-agent AI layer that can answer questions about your workspace and draft real changes to it — every write goes through draft, confirmation, and apply, so nothing lands without your approval.

## Workspaces

Three ways to work, one system underneath. Roles, access codes and progress tracking behave the same everywhere.

- **Organizations** — dedicated spaces with roles (moderator, member, individual), per-member permissions, custom org roles, invites and join codes.
- **Teams** — project-level collaborators, real-time chat and timelines against the same project.
- **Personal** — private notes and deadlines that never reach a team feed.

## What it does

### Projects and tasks
- Interactive timelines and milestones
- Tasks with status, priority, assignee, due date, acceptance criteria
- Task comments and a full activity log
- Progress dashboards and charts

### Notes
- Sticky notes grouped into notebooks, with sharing
- Password-locked notes — content is encrypted with AES-256-GCM under a key derived from the password, and a locked note is never sent to the AI layer
- Full-text search across the workspace

### Events
- Public event pages with images and details
- Region targeting across the Bulgarian regions, picked on a map
- RSVPs (going / maybe / not going), comments and likes
- Reminder notifications for upcoming events

### Communication
- Direct messages and project chat over a standalone WebSocket server
- Live notifications for tasks, projects, events, likes, comments and replies
- Calendar view unifying tasks, events and dated notes

### AI agent suite
Six conversational agents, routed automatically — the user never has to pick one. A1 is the front door: it reads the workspace and writes only to the user's personal memory and reminders. Anything that changes workspace data is handed to the specialist that owns it, and every such change is a draft the user confirms before it is applied, with an undo window afterwards.

| Agent | Persona | Domain | Changes workspace data |
|-------|---------|--------|------------------------|
| A1 Workspace Concierge | Mentor | Questions, summaries, next actions, reminders, routing | No |
| A2 Task Planner | Odysseus | Turns goals (or an uploaded PDF) into a backlog | Yes |
| A3 Notes Vault | Mnemosyne | Creates, edits and deletes notes | Yes |
| A4 Events Publisher | Iris | Events, comments, RSVPs and likes | Yes |
| A5 Organization Admin | Solon | Membership, roles and permissions | Yes |
| A6 Project Manager | Daedalus | Creates, renames, updates and archives projects | Yes |

A workspace admin can rename any persona (`src/lib/agentNames.ts`).

Scheduled agents run on the clock from the WebSocket server's scheduler, which checks every five minutes:

- **Daily Brief** — a summary of what needs attention, at the hour the user picks.
- **Risk Radar** — overdue, blocked and stalled work. Detection is a database query rather than a model call, so findings are reproducible and still appear when the AI budget is spent.
- **Weekly Retro** — once a week: tasks closed, created, carried over and stalled.
- **Meeting Prep** — a short brief before meetings from a connected calendar.
- **Custom schedules** — a question the user writes ("every Monday, list the unassigned tasks"), answered with A1's read-only tools.

Supporting machinery: per-user memory with agent scoping, conversation history with rolling summaries, a tool inspector, per-user rate limits (interactive and scheduled budgets are separate), and structured observability on every model call.

## Built with

- **Frontend:** Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS v4, shadcn/ui, GSAP
- **API:** tRPC v11
- **Auth:** NextAuth.js v5 — credentials with argon2, Google and Microsoft Entra ID, email verification, password reset, login lockout
- **Database:** PostgreSQL 16 with pgvector (Docker Compose locally, Supabase in production) and Drizzle ORM
- **Real-time:** Socket.IO in a standalone server process, optional Redis fan-out for multi-instance
- **AI:** any OpenAI-compatible endpoint with native tool calling, configured per environment
- **Services:** Resend (email), UploadThing (uploads), OpenStreetMap (event map + Nominatim geocoding, no key)
- **i18n:** next-intl — English and Bulgarian offered; German, Spanish and French message files exist but are incomplete and not exposed
- **Testing:** Vitest, Testing Library, plus a separate integration suite

## Project structure

```
KAIROS/
├── docs/                   # Design docs, agent specs, research
├── public/                 # Static assets
├── scripts/                # bootstrap, demo seed, schema check, SQL helpers, probes
├── src/
│   ├── app/                # App Router: (app), (auth), (marketing), api
│   ├── components/         # Feature-based React components
│   ├── hooks/              # Shared client hooks
│   ├── i18n/               # Locale config and message files
│   ├── lib/                # Utilities
│   ├── server/
│   │   ├── api/            # tRPC routers
│   │   ├── auth/           # NextAuth configuration
│   │   ├── billing/        # Plans, entitlements, Stripe checkout and webhook
│   │   ├── db/             # Drizzle schema and migrations
│   │   ├── llm/            # Agents: orchestrator, prompts, context, tools
│   │   ├── security/       # Rate limiting, encryption
│   │   └── ws/             # WebSocket emit and signing
│   ├── styles/             # Global styles
│   └── trpc/               # tRPC client setup
├── tests/                  # Unit, component and integration tests
├── ws-server/              # Standalone WebSocket server and scheduler
├── .env.example            # Environment template
├── docker-compose.yml      # Local PostgreSQL 16 + pgvector
├── drizzle.config.ts       # Database/ORM configuration
├── next.config.ts          # Next.js configuration
└── server.ts               # Custom HTTP server entry
```

## Getting started

### Requirements

| | |
|---|---|
| **Node.js** | 22.18 or newer (24 LTS recommended). `pnpm dev` and `pnpm start` run `server.ts` with Node's built-in TypeScript support, which older versions lack. |
| **pnpm 10** | `corepack enable` (ships with Node) or `npm i -g pnpm@10`. |
| **Database** | Docker Desktop (Windows, macOS) or Docker Engine (Linux), *or* your own PostgreSQL 16 with **pgvector 0.7 or newer** (see [Without Docker](#without-docker)). |
| **Memory** | 16 GB RAM for `pnpm dev`: the dev server keeps every compiled route in one process and grows to 6–7 GB. For a demo, use the production build (`pnpm preview`). |

### Quick start

```bash
git clone https://github.com/tuncheva/kairos.git
cd kairos
corepack enable
pnpm install
pnpm bootstrap          # .env, database, migrations, demo data; asks for the AI key (Enter skips)
```

Then, in two terminals:

```bash
pnpm dev                # the app → http://localhost:3000
pnpm ws:dev             # realtime chat, notifications and the scheduled agents (port 3001)
```

`pnpm bootstrap` (`scripts/setup.mjs`) is safe to re-run. It:

1. checks Node, the dependencies and argon2's native binary;
2. writes `.env`: generates `AUTH_SECRET` and `WS_SECRET`, sets the local database and `TEST_DATABASE_URL`, and never overwrites a value you set;
3. starts PostgreSQL 16 + pgvector with `docker compose up -d --wait db` (published on 127.0.0.1 only), which also creates `kairos_test` for the integration tests;
4. runs `pnpm db:migrate`, the search indexes (`scripts/sql/search-indexes.sql`) and `pnpm db:verify`, which fails when anything is missing;
5. seeds the demo workspace (`pnpm db:seed`) and prints the demo accounts.

Options: `--no-docker` (use the `DATABASE_URL` in `.env`), `--db-port=5433` (5432 is taken), `--reset-demo`, `--no-seed`, `--yes` (no questions), `--check` (report only, writes nothing), `--help`.

### The AI key

Everything except the AI agents works without one. To turn them on, put a provider preset and its key in `.env`, for example Gemini (a free key from Google AI Studio):

```dotenv
LLM_PROVIDER=gemini
LLM_API_KEY_GEMINI=<your key>
```

The presets are in `src/server/llm/core/providers.ts`; any other OpenAI-compatible endpoint works with `LLM_BASE_URL`, `LLM_API_KEY` and `LLM_MODEL`. Restart `pnpm dev` and `pnpm ws:dev`, then check the endpoint with `pnpm llm:probe` (it must report native tool calling). Semantic search over documents needs an embedding model (`.env.example`, section on embeddings); keyword search works without it.

### Demo workspace

`pnpm db:seed` creates the organisation „Наука за всички“ with two projects, twelve tasks, notes and notebooks (one note locked), three events with RSVPs and comments, project and direct chat, and an indexed PDF brief. Деси's Daily Brief and Risk Radar are switched on, and the radar has already run once, so the dashboard shows its findings. No AI conversation is stored: the assistant's answers appear only once a model is configured.

All five accounts share one password, printed by `pnpm bootstrap` (`DEMO_PASSWORD` in `scripts/seed-demo.ts`); the locked note's PIN is `DEMO_NOTE_PIN` in the same file.

| Account | Role |
|---|---|
| `desi@demo.kairos.local` | creates the organisation and owns both projects |
| `ivan@demo.kairos.local` | member (worker) |
| `elena@demo.kairos.local` | member (worker) |
| `petar@demo.kairos.local` | mentor: follows the work |
| `maria@demo.kairos.local` | no organisation, personal workspace only |

The names and content are invented, and `.local` addresses cannot receive mail. The seed refuses `NODE_ENV=production` and any database that is not on this machine; `pnpm db:seed --reset` recreates the accounts.

### Production build (demos, screenshots)

```bash
pnpm preview            # next build, then the production server on :3000
pnpm ws:dev             # still needed for realtime and the scheduled agents
```

`pnpm start` serves an existing build. Both pass `--prod` to `server.ts`, so the production server runs whatever `NODE_ENV` says, on Windows too.

### Tests and evaluation

```bash
pnpm check              # lint, typecheck, theme tokens, migration journal
pnpm test               # unit and component tests, and the offline routing evaluation
pnpm test:integration   # real tRPC procedures against kairos_test (TEST_DATABASE_URL)
pnpm eval:live          # the evaluation against the configured model: needs the AI key and spends quota
```

The offline evaluation (`tests/agents/evals/routing.test.ts`) checks the golden set's expected outputs against the schema and the routing code, with no model. `pnpm eval:live` sends the same cases to the configured model and writes a report per run, named by date and model, to `docs/diploma/evals/`.

CI (`.github/workflows/ci.yml`) runs the checks, the unit suite, the integration suite on PostgreSQL 16, a production build, and a smoke job that sets up a fresh clone with `pnpm bootstrap`, starts the production server and requests pages without a session (`scripts/setup-smoke.mjs`).

### Without Docker

You need PostgreSQL 16 with pgvector **0.7 or newer** (migration 0049 uses `halfvec`) and a superuser role: migration 0044 creates the `vector` extension, and the integration tests create it again in each scratch schema.

- **Windows**: PostgreSQL 16 from the EDB installer, and pgvector built with the Visual Studio Build Tools (pgvector's README, “Windows”). Docker Desktop is much simpler.
- **macOS**: `brew install postgresql@16 pgvector`, then `brew services start postgresql@16`.
- **Linux**: the PGDG apt repository and `postgresql-16-pgvector`. Ubuntu 24.04's own package is 0.6.0, which is too old.

Then, as a superuser:

```sql
CREATE ROLE kairos LOGIN SUPERUSER PASSWORD 'kairos';  -- local only
CREATE DATABASE kairos OWNER kairos;
CREATE DATABASE kairos_test OWNER kairos;             -- leave it empty: no extension in public
```

and run `pnpm bootstrap --no-docker`.

### Troubleshooting

| Symptom | Fix |
|---|---|
| Port 5432 is already in use | A PostgreSQL installed on this machine is running: stop it, use it (`pnpm bootstrap --no-docker`), or `pnpm bootstrap --db-port=5433`. |
| `type "halfvec" does not exist` during migrate | pgvector is older than 0.7 (see *Without Docker*). |
| `argon2` does not load (Windows on ARM) | There is no prebuilt binary for that platform: install the Visual Studio C++ Build Tools, then `pnpm rebuild argon2`. |
| `ERR_UNKNOWN_FILE_EXTENSION ".ts"` on `pnpm dev` | Node is older than 22.18. |
| `AUTH_SECRET` or `WS_SECRET` "is the public example value" | `.env` was copied from an old example: delete the line and run `pnpm bootstrap`. |
| Chat and notifications do not update live | `pnpm ws:dev` is not running, or `NEXT_PUBLIC_WS_URL` does not point at it. |
| Uploading a document fails | `UPLOADTHING_TOKEN` is not set (see `.env.example`); everything else works without it. |

### Hosting

The app and the WebSocket server are two processes, and both have to be hosted:

- **The app** (`pnpm build`, then `pnpm start`; or Vercel) with `AUTH_SECRET`, `DATABASE_URL` (and `DATABASE_DIRECT_URL` for Supabase), `WS_SECRET`, `NEXT_PUBLIC_APP_URL` set to the https domain, and `NEXT_PUBLIC_WS_URL` set to the WebSocket server's public https address. `NEXT_PUBLIC_*` values are inlined by `next build`: set them **before** building and rebuild after changing them. Left at localhost, the browser looks for the WebSocket server on the visitor's own machine.
- **The WebSocket server** (`node --import tsx ws-server/index.ts`, a long-running process, so not on serverless hosting) with the same `WS_SECRET` and `DATABASE_URL`, `NEXT_PUBLIC_APP_URL` (the app it calls and accepts connections from) and `WS_PORT`. It answers `GET /health`. Its scheduler is what runs the scheduled agents and the event and task reminders: without it they do not run in production.

Every variable is described in `.env.example`. Never copy the local `.env` into a hosting dashboard.

## Scripts

| Command | Purpose |
|---------|---------|
| `pnpm bootstrap` | First-time setup: `.env`, database, migrations, search indexes, demo data |
| `pnpm dev` | Next.js dev server |
| `pnpm ws:dev` | WebSocket server and AI scheduler |
| `pnpm build` / `pnpm start` | Production build and serve |
| `pnpm preview` | Build, then serve the production build |
| `pnpm check` | Lint, typecheck, theme tokens, migration journal |
| `pnpm test` | Unit and component tests |
| `pnpm test:integration` | Integration suite (needs `TEST_DATABASE_URL`) |
| `pnpm eval:live` | Evaluation against the configured model |
| `pnpm db:migrate` / `db:generate` / `db:studio` | Drizzle migrations (`db:push` is not used, see ADR-0003) |
| `pnpm db:verify` | Check the schema, extensions and indexes; fails when something is missing |
| `pnpm db:seed` | Demo workspace (`--reset` recreates it) |
| `pnpm db:embed` | Embed existing rows after enabling or changing the embedding model |
| `pnpm format:write` | Prettier |
| `pnpm llm:probe` | Check the configured model for tool-calling support |
| `pnpm stripe:*` | Stripe CLI helpers for local billing |

## Накратко на български

KAIROS е уеб платформа за работни пространства, проекти, задачи, бележки, събития и чат, с вграден мултиагентен слой с изкуствен интелект: шест разговорни агента и планирани агенти. Всяка промяна, предложена от агент, е чернова, която потребителят потвърждава, преди да се приложи.

За да го пуснете локално, са нужни Node.js 22.18 или по-нов, pnpm 10 и Docker (или PostgreSQL 16 с pgvector 0.7+). Изпълнете `pnpm install` и `pnpm bootstrap`: командата създава `.env` със случайно генерирани тайни, стартира базата, прилага миграциите и индексите за търсене, проверява схемата и зарежда демонстрационни данни. След това стартирайте `pnpm dev` и `pnpm ws:dev` и отворете http://localhost:3000. Демонстрационните акаунти са в таблицата „Demo workspace“ по-горе, а паролата се отпечатва в края на `pnpm bootstrap`.

Без ключ за езиков модел всичко работи освен агентите. За да ги включите, добавете в `.env` доставчик и ключ (например `LLM_PROVIDER=gemini` и `LLM_API_KEY_GEMINI`). Тестовете се пускат с `pnpm test` и `pnpm test:integration`, а оценката срещу модела — с `pnpm eval:live`.

## Developer

**Tina Tuncheva** — Full-stack developer  
Email: tinatuncheva27@itpg-varna.bg

---

<div align="center">
  <em>KAIROS. For the perfect timing.</em>
</div>
