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
Six conversational agents, routed automatically — the user never has to pick one. A1 is the front door and is strictly read-only; anything that changes data is handed to the specialist that owns it.

| Agent | Domain | Writes |
|-------|--------|--------|
| A1 Workspace Concierge | Questions, summaries, next actions, routing | No |
| A2 Task Planner | Turns goals (or an uploaded PDF) into a backlog | Yes |
| A3 Notes Vault | Creates, edits and deletes notes | Yes |
| A4 Events Publisher | Events, comments, RSVPs and likes | Yes |
| A5 Organization Admin | Membership, roles and permissions | Yes |
| A6 Project Manager | Creates, renames, describes and archives projects | Yes |

Every write is drafted first, shown to the user, and applied only after they confirm it. Applying a plan happens once and all at once (a second click returns the first result; a failure leaves nothing half-written), and every applied plan can be undone for ten minutes, on the free plan too. Undo restores only what nobody has changed since; a colleague's later edit is kept and reported.

Two scheduled agents run on the clock, opt-in per user under Settings:

- **Daily Brief** — a summary of what needs attention.
- **Risk Radar** — overdue work and stalled projects. Detection is a database query rather than a model call, so findings are reproducible and still appear when the AI budget is spent.

Supporting machinery: per-user memory with agent scoping, conversation history with rolling summaries, a tool inspector, per-user rate limits (interactive and scheduled budgets are separate), and structured observability on every model call.

## Built with

- **Frontend:** Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS v4, GSAP, Chart.js, Phosphor icons
- **API:** tRPC v11
- **Auth:** NextAuth.js v5 — credentials with argon2, Google and Microsoft Entra ID, email verification, password reset, login lockout
- **Database:** PostgreSQL with pgvector (0.7 or later, for `halfvec`) and Drizzle ORM
- **Real-time:** Socket.IO in a standalone server process, optional Redis fan-out for multi-instance
- **AI:** any OpenAI-compatible endpoint with native tool calling, configured per environment; optional embeddings for semantic search over tasks, notes and documents
- **Billing:** Stripe (Pro and Team plans)
- **Services:** Resend (email), UploadThing (uploads), OpenStreetMap (event map + Nominatim geocoding, no key)
- **i18n:** next-intl — English and Bulgarian offered; German, Spanish and French message files exist but are incomplete and not exposed
- **Testing:** Vitest, Testing Library, plus a separate integration suite

## Project structure

```
KAIROS/
├── docs/                   # Design docs, agent specs, research
├── public/                 # Static assets
├── scripts/                # Probes, eval runners, seeds, backfills, SQL helpers
├── src/
│   ├── app/                # App Router: (app), (auth), (marketing), api
│   ├── components/         # Feature-based React components
│   ├── hooks/              # Shared client hooks
│   ├── i18n/               # Locale config and message files
│   ├── lib/                # Utilities
│   ├── server/
│   │   ├── api/            # tRPC routers
│   │   ├── auth/           # NextAuth configuration
│   │   ├── billing/        # Plans, entitlements, Stripe
│   │   ├── db/             # Drizzle schema and migrations
│   │   ├── demo/           # Demo workspace seed
│   │   ├── llm/            # Agents: orchestrator, prompts, context, tools
│   │   ├── security/       # Rate limiting, encryption
│   │   └── ws/             # WebSocket emit and signing
│   ├── styles/             # Global styles
│   └── trpc/               # tRPC client setup
├── tests/                  # Unit, component and integration tests
├── ws-server/              # Standalone WebSocket server and scheduler
├── .env.example            # Environment template
├── drizzle.config.ts       # Database/ORM configuration
├── next.config.ts          # Next.js configuration
└── server.ts               # Custom HTTP server entry
```

## Getting started

Requires Node 20+, pnpm 10, and a PostgreSQL database with the pgvector extension (0.7 or later).

1. Clone the repository.
2. Copy `.env.example` to `.env` and fill in the values. `AUTH_SECRET`, `DATABASE_URL` and `WS_SECRET` are required and validated at startup; OAuth, uploads, email, maps and Redis are optional and their features stay off until set.
3. Install dependencies: `pnpm install`
4. Create the database schema: `pnpm db:migrate`. Use the migrations, not `db:push`: the embedding columns live only in the migrations, because Drizzle has no pgvector type, and `db:push` would leave them out.
5. Start the app: `pnpm dev`
6. Start the WebSocket server in a second terminal: `pnpm ws:dev`

Optional:

- Verify your AI endpoint supports native tool calling: `pnpm llm:probe`
- Add search indexes: `psql "$DATABASE_DIRECT_URL" -f scripts/sql/search-indexes.sql`
- Embed existing tasks, notes and documents after setting `LLM_EMBEDDING_MODEL`: `pnpm db:embed`

### Demo workspace

`pnpm db:seed:demo` writes a fictional workspace into the database: the organization "Design" with seven members, four projects, 25 tasks, ten notes (one locked), five events and five documents. It is the same workspace the agent evaluation runs against (`tests/agents/evals/data/workspace.json`), with its dates moved to today. Run it again at any time: it replaces the previous demo and touches nothing else. Then run `pnpm db:embed`. The script prints the sign-in details. The demo walkthrough is `docs/diploma/demo/demo-script.md`.

## Scripts

| Command | Purpose |
|---------|---------|
| `pnpm dev` | Next.js dev server |
| `pnpm ws:dev` | WebSocket server and AI scheduler |
| `pnpm build` / `pnpm start` | Production build and serve |
| `pnpm check` | Lint and typecheck |
| `pnpm test` | Unit and component tests |
| `pnpm test:integration` | Integration suite (needs a real database with pgvector) |
| `pnpm db:generate` / `db:migrate` / `db:push` / `db:studio` | Drizzle workflows |
| `pnpm db:seed:demo` | Write the demo workspace (see above) |
| `pnpm db:embed` | Embed every task, note and document chunk that has no embedding yet |
| `pnpm eval:compare` / `eval:summary` | Agent evaluation (see below) |
| `pnpm eval:data-card` | Regenerate the evaluation data card |
| `pnpm deps:list` | Regenerate the list of libraries with installed versions and licenses |
| `pnpm format:write` | Prettier |
| `pnpm llm:probe` | Check the configured model for tool-calling support |

## Evaluation

The agents are measured on a fixed set of requests over the fictional workspace (`tests/agents/evals/`): 71 development cases and a frozen test set of 40 (20 requests, each in English and Bulgarian), whose hash is locked in `data/test-split.lock.json`. Each case says what a correct turn does: answer, ask, or hand off, and which tools or domains it must touch. The protocol, the metrics and the hypothesis test are in `docs/diploma/evals/protocol.md`; the data card is `docs/diploma/evals/data-card.md`.

Offline, with no model: `pnpm test` replays a hand-written correct response for every case through the real schemas and routing, so the contract itself is checked on every commit.

Live, against real models: the multi-agent system and a single-agent baseline run the same cases, on the same model, and are scored the same way. The models are listed in `docs/diploma/evals/models.json`. Each model reads its provider's own key from `.env` (`LLM_API_KEY_GEMINI`, `LLM_API_KEY_NVIDIA`), never the shared one. To reproduce the numbers, one command per model:

```bash
pnpm llm:probe
EVAL_MODELS=gemini-3.8-flash pnpm eval:compare
EVAL_MODELS=gpt-oss-20b pnpm eval:compare
EVAL_MODELS=kimi-k3 pnpm eval:compare
pnpm eval:summary
```

Each run writes `docs/diploma/evals/compare/<model>/{single,multi}-test.{json,md}`, and the summary writes `docs/diploma/evals/summary-<date>-test.md`, with accuracy and its confidence interval, McNemar's test, the Bulgarian–English gap, latency and tokens. A run that stops (quota, Ctrl-C) resumes from its report. `EVAL_SPLIT=dev` runs the development set instead; `EVAL_REPEAT` sets the repeats per case (default 3). The demo turns are a separate set, run as a rehearsal before the defense: `EVAL_SPLIT=demo EVAL_MODE=multi EVAL_REPEAT=5`.

## Third-party code, models and data

- **Libraries:** every dependency, with the installed version and its license, is in `docs/diploma/dependencies.md`, generated by `pnpm deps:list`. No library code is copied into the repository; all of it comes through the package manager.
- **Scaffold:** the project started from create-t3-app 7.40.0 (Next.js, tRPC, Drizzle, NextAuth, `@t3-oss/env-nextjs`).
- **Fonts and icons:** Inter, Source Serif 4 and IBM Plex Mono (SIL Open Font License, self-hosted through Fontsource); Phosphor icons (MIT).
- **Maps:** place search through the OpenStreetMap Nominatim service; map data © OpenStreetMap contributors (ODbL).
- **Language models:** none is bundled or trained here. The agents call a model over an OpenAI-compatible API, chosen in `.env`. The models evaluated are Gemini 3.8 Flash (Gemini API), gpt-oss-20b and Kimi K3 (NVIDIA NIM); their terms are summarized in `docs/diploma/evals/models.json`, and only a model whose terms allow personal data may be the default (ADR-0015). Embeddings use the model in `LLM_EMBEDDING_MODEL` (`.env.example` suggests `nvidia/nemotron-3-embed-1b`).
- **Evaluation data:** the workspace, the requests and the documents in `tests/agents/evals/` were written by the author and are fictional; no person, email or organization in them is real.
- **AI-assisted development:** parts of the code were written with Claude Code; those commits carry a `Co-Authored-By` trailer.

## Developer

**Tina Tuncheva** — Full-stack developer  
Email: tinatuncheva27@itpg-varna.bg

---

<div align="center">
  <em>KAIROS. For the perfect timing.</em>
</div>
