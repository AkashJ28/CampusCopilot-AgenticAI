# Campus Copilot

<div align="center">

![Node.js](https://img.shields.io/badge/Node.js-20+-339933?style=for-the-badge&logo=node.js&logoColor=white)
![Express](https://img.shields.io/badge/Express-5.1-000000?style=for-the-badge&logo=express&logoColor=white)
![React](https://img.shields.io/badge/React-19.2-61DAFB?style=for-the-badge&logo=react&logoColor=black)
![Python](https://img.shields.io/badge/Python-3.11+-3776AB?style=for-the-badge&logo=python&logoColor=white)
![FastAPI](https://img.shields.io/badge/FastAPI-0.169-009688?style=for-the-badge&logo=fastapi&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?style=for-the-badge&logo=postgresql&logoColor=white)
![LangChain](https://img.shields.io/badge/LangChain-1.x-121212?style=for-the-badge)
![Azure OpenAI](https://img.shields.io/badge/Azure_OpenAI-GPT--4-0078D4?style=for-the-badge&logo=microsoft-azure&logoColor=white)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-3.4-38B2AC?style=for-the-badge&logo=tailwind-css&logoColor=white)

**A hardened, multi-channel academic & placement AI assistant powered by role-scoped LangChain tool calling, zero-trust cross-service identity grounding, Telegram integration, and real-time ops telemetry.**

[Overview](#overview) • [Architecture](#system-architecture) • [Features](#key-features) • [AI Agent & 12 Tools](#ai-agent-engine--12-purpose-built-tools) • [Security Model](#security--identity-grounding) • [Observability & Ops](#observability--ops-console) • [Database & Migrations](#database-schema--migrations) • [API Reference](#api-reference) • [Setup](#installation--setup) • [Deployment & DR](#deployment-ci--disaster-recovery) • [Testing](#testing--verification)

</div>

---

## Overview

**Campus Copilot** unifies university academic records behind a natural-language conversational interface available on both the **Web App** (React) and **Telegram Bot** (`t.me/Campus_CopilotBot` in production).

- **Students** ask about class schedules, next lectures, enrolled courses, CGPA, cleared credits, placement applications, and recruiter GPA eligibility.
- **Professors** ask about teaching schedules, assigned classes, and rosters for classes they teach.
- **General catalog queries** search courses, view course/section details, and check the active semester.
- **Strict domain-scope guardrails** refuse off-topic requests (code generation, debugging, essays, homework solutions, general trivia) before calling the LLM.

---

## System Architecture

Campus Copilot runs as a decoupled frontend (Vercel) + containerized backend gateway & FastAPI AI agent (Render / Docker with `tini` and non-root `app` user) backed by PostgreSQL (Neon with verified TLS).

```text
┌──────────────────────────────────────────────────────────────────────┐
│                         PRESENTATION LAYER                           │
│   React 19.2 SPA (Vercel)          Telegram Bot API (Webhook)        │
│   Strict CSP + Security Headers    Private chat + secret_token       │
└───────────────┬─────────────────────────────────┬────────────────────┘
                │ HTTPS + Bearer JWT              │ POST /api/channels/
                │ + X-Request-Id                  │ telegram/webhook
                ▼                                 ▼
┌──────────────────────────────────────────────────────────────────────┐
│                        APPLICATION LAYER                             │
│                 Express 5 Gateway (Port 3001)                        │
│  • Security headers, strict CORS, X-Request-Id propagation           │
│  • Rate limiting + per-email login lockout + daily AI usage cap      │
│  • Minimal login JWT hydrated from PostgreSQL on every request       │
│  • Webhook dedup (ProcessedWebhookUpdates) + bounded async queue     │
│  • Circuit breaker + Ops console (/ops, /api/metrics, SSE stream)    │
└───────────┬─────────────────────────────────────────┬────────────────┘
            │ PostgreSQL Pool (verified TLS)          │ X-Internal-Key +
            │ + statement/lock/idle-tx timeouts       │ 5m HS256 JWT +
            ▼                                         │ X-Request-Id
┌───────────────────────────┐                         ▼
│        DATA LAYER         │        ┌─────────────────────────────────┐
│     PostgreSQL 16         │        │      INTELLIGENCE LAYER         │
│  Core academic tables +   │        │   FastAPI AI Agent (127.0.0.1)  │
│  UserChannels +           │◄───────┤  • Constant-time X-Internal-Key │
│  ChannelLinkTokens +      │ X-Int  │    + stdlib HS256 JWT verify    │
│  ProcessedWebhookUpdates  │ + JWT  │  • Per-role closure-bound tools │
│  schema_migrations        │        │  • Off-topic guardrail          │
└───────────────────────────┘        │  • Azure OpenAI (default) /     │
                                     │    optional Ollama local tier   │
                                     └─────────────────────────────────┘
```

### Request Flow (`POST /api/chat`)

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Web as React 19 Client
    participant API as Express 5 Gateway
    participant DB as PostgreSQL 16
    participant Agent as FastAPI Agent
    participant LLM as Azure OpenAI / Ollama

    User->>Web: Submits message
    Web->>API: POST /api/chat (Bearer JWT, X-Request-Id)
    API->>DB: Verify is_active & token_version; hydrate user claims
    API->>API: Enforce rate limit, daily AI cap & circuit breaker
    API->>Agent: POST /ask (X-Internal-Key, 5m HS256 JWT, X-Request-Id)
    Agent->>Agent: Verify internal key & JWT; check off-topic guardrail
    Agent->>LLM: Invoke role-scoped LangChain executor (closure-bound IDs)
    LLM-->>Agent: Tool call request
    Agent->>API: GET /api/... (X-Internal-Key, forwarded JWT, X-Request-Id)
    API->>DB: Enforce token_version + role/object ownership (BOLA)
    DB-->>API: Grounded records
    API-->>Agent: JSON result
    Agent-->>API: { response, metadata }
    API-->>Web: { reply, metadata }
```

---

## Key Features

- **Student Copilot:** Day-filtered timetable, enrollments with credits & `grade_point`, CGPA & cleared/total credits, existing placement offers, and GPA-cutoff recruiter eligibility.
- **Faculty Copilot:** Teaching schedules, assigned courses/classes, and ownership-scoped class rosters.
- **University Catalog:** Course search, course details, section schedules, and active/latest semester resolution.
- **Telegram Bot Integration:** One-time SHA-256-hashed deep-link tokens (`10 min` TTL), private-chat-only `msg.from.id` binding, atomic `update_id` deduplication, bounded async queue drained on `SIGTERM`, IPv4 keep-alive retries, `/help`, `/whoami`, `/unlink`, and self-service web unlink (`DELETE /api/channels/linked/:platform`). Plaintext `/link` password collection is permanently removed and blocked case-insensitively.
- **Resilient Frontend:** Mobile-friendly `dvh` layout, `break-words`, `>=44px` tap targets, `ErrorBoundary`, `AbortController` request cancellation, `useRef` double-submit lock, boot JWT `exp` validation, `401` draft prompt preservation, `X-Request-Id` error references, dark/light theme toggle, and strict CSP via `frontend/vercel.json`.

---

## AI Agent Engine & 12 Purpose-Built Tools

Tools are built **per request** via deny-by-default allowlists (`build_tools_for_identity`). `student_id` and `professor_id` are bound via Python closures and **removed from LLM-facing tool schemas**.

| # | Tool Name | Scope | Target Endpoint |
|---|-----------|-------|-----------------|
| 1 | `get_student_schedule` | Student | `GET /api/students/:id/schedule` |
| 2 | `get_student_enrollments` | Student | `GET /api/students/:id/enrollments` |
| 3 | `get_student_placements` | Student | `GET /api/students/:id/placements` |
| 4 | `get_student_performance` | Student | `GET /api/students/:id` + `/enrollments?status=Completed` |
| 5 | `check_job_eligibility` | Student | `GET /api/placements/eligibility/:studentId` |
| 6 | `get_professor_classes` | Professor | `GET /api/professors/:id/classes` |
| 7 | `get_professor_schedule` | Professor | `GET /api/professors/:id/schedule` |
| 8 | `get_students_in_class` | Professor | `GET /api/classes/:class_id/students` |
| 9 | `search_courses` | General | `GET /api/courses/search?q=:query` |
| 10 | `get_course_details` | General | `GET /api/courses/:id` |
| 11 | `get_class_schedule` | General | `GET /api/courses/classes/:class_id/schedule` |
| 12 | `get_current_semester` | General | `GET /api/semesters/current` |

By default `ENABLE_LOCAL_LLM=false` (cloud-only Azure OpenAI). Local hybrid routing via Ollama (`qwen2.5-coder:7b`) can be opted in explicitly.

---

## Security & Identity Grounding

- **Minimal Login JWT + Live DB Hydration:** `POST /api/auth/login` signs only `{ userId, tokenVersion }` with `HS256` (`3h` TTL). `authMiddleware` queries PostgreSQL on every protected request to check `is_active`, match `token_version`, and hydrate mutable user attributes (`role`, `email`, `name`, `entryDate`, `studentId`, `professorId`).
- **Immediate Revocation:** `POST /api/auth/change-password` atomically bumps `Users.token_version` and revokes all linked channels and unused link tokens inside one transaction.
- **Cross-Service Zero Trust:** Express mints a 5-minute `HS256` JWT and sends `X-Internal-Key` + `Authorization: Bearer ...` + `X-Request-Id` to FastAPI. FastAPI verifies both in constant time (`hmac.compare_digest`), ignores caller-supplied `user_identity`, and forwards the same headers back to Express. Both `internalAuthMiddleware` and `TimingCallbackHandler` (`raise_error = True`) fail closed.
- **Object-Level Authorization (BOLA):** All 7 internal academic routers enforce role and ownership predicates (`student_id`, professor-to-class ownership joins, etc.).
- **Auth Hardening:** Public registration is disabled by default (`ALLOW_PUBLIC_REGISTER=true` required) and restricted to `Student`. Login uses constant-time dummy bcrypt checks, verifies password before `is_active`, normalizes emails lowercase, and applies bounded **per-email login lockout** (`429` + `Retry-After`).
- **Rate Limits & Production Guards:** Bounded in-memory rate limiters across auth, chat, Telegram, and ops health auth; `ENABLE_RATE_LIMIT=false` is ignored when `NODE_ENV=production`.
- **Transport & Header Hardening:** Verified PostgreSQL TLS (`rejectUnauthorized: true`, optional `DB_SSL_CA`), strict credentialed CORS (no `*`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `HSTS`, `Referrer-Policy`, `Permissions-Policy`, strict API/Ops/Vercel CSPs, and disabled FastAPI OpenAPI docs in production.
- **Webhook Security:** Telegram webhook fails closed without `TELEGRAM_WEBHOOK_SECRET`, verifies `X-Telegram-Bot-Api-Secret-Token` with `crypto.timingSafeEqual`, requires `msg.chat.type === "private"`, and binds accounts to immutable `msg.from.id`.

---

## Observability & Ops Console

- **Admin-Only Ops Console (`/ops`):** Login via `POST /ops/login` (`HEALTH_READY_SECRET`) issuing an `HttpOnly; SameSite=Strict` `ops_session` cookie containing a revocable `jti` (`POST /ops/logout` invalidates the token server-side). Supports `X-Health-Secret` header auth (rate-limited on failures); query-string secrets are rejected.
- **Health & Telemetry Endpoints:**
  - `GET /api/health` — Shallow DB-free/LLM-free liveness probe.
  - `GET /api/health/ready` — Protected deep probe (PostgreSQL + FastAPI `/health`).
  - `GET /api/metrics` — Rolling HTTP/latency/security/daily AI usage snapshot.
  - `GET /api/telemetry/stream` — Bounded, shared-broadcast SSE stream (`OPS_SSE_MAX_CLIENTS`, default `10`) with graceful teardown on shutdown.
- **Alerting & Tracing:** End-to-end validated `X-Request-Id` across React → Express → FastAPI → Express. Structured JSON logging (`backend/utils/logger.js`) with secret/regex redaction, truncation, cycle safety, and stack stripping from telemetry. `notifier.js` enforces cooldown persistence across flapping, sanitized webhook envelopes (no raw `err.message`), `activeAlerts` cap/TTL, and HMAC-signed firing-only remediation webhooks.

---

## Database Schema & Migrations

Base tables live in `backend/db.sql` (kept local/gitignored along with `backend/populate_db.sql`). Versioned, idempotent migrations are tracked in `schema_migrations` and executed with an advisory lock:

- `backend/migrations/001_research_columns.sql` — `Enrollments.grade_point`, `Semesters.status`, `Recruiters.min_gpa_required` (calendar-derived status backfill, no synthetic grades).
- `backend/migrations/002_auth_token_version.sql` — `Users.token_version`.
- `backend/migrations/003_channels_and_webhook_dedup.sql` — `UserChannels`, `ChannelLinkTokens`, `ProcessedWebhookUpdates`, and lookup/TTL indexes.

Apply migrations with:

```bash
cd backend
DATABASE_URL="postgres://..." node migrations/run_migrations.js
```

For local dev seeding, `backend/populate_db.sql` (gitignored) uses valid PostgreSQL syntax, natural-key FK lookups, deterministic sample grades, unique random per-user bcrypt hashes via `pgcrypto`, and a safety guard refusing to truncate populated `Users` tables unless `SET app.allow_seed_truncate = 'true';` is set in-session.

---

## Tech Stack

| Layer | Technologies |
|-------|--------------|
| **Frontend** | React 19.2, React Router DOM 7, Tailwind CSS 3.4, Framer Motion 12, Lucide React, Axios, Testing Library |
| **Backend** | Node.js 20+, Express 5.1, `pg` 8.16, `jsonwebtoken`, `bcryptjs`, Luxon, Axios, `node:test` |
| **AI Agent** | Python 3.11+, FastAPI 0.169, Starlette 1.11, Uvicorn 0.58, Pydantic 2.14, `langchain-core` 1.9, `langchain-openai` 1.8, `langchain-classic` 1.1, Requests 2.34, `python-dotenv` 1.2 |
| **Database** | PostgreSQL 16 (Neon in production) |
| **Infra & CI** | Docker (`tini`, non-root `app`, stdlib `HEALTHCHECK`), Vercel, Render, GitHub Actions CI |

---

## Directory Structure

```text
CampusCopilot-TY/
├── .github/workflows/ci.yml        # Backend, frontend, ai-agent & shell CI + blocking audits
├── Dockerfile                      # Multi-stage Node 20 + Python 3.11 runtime (non-root, tini)
├── start.sh                        # Coordinated startup (FastAPI wait + graceful shutdown)
├── scripts/
│   ├── backup_db.sh                # pg_dump backup script
│   └── restore_db.sh               # Disposable/verified pg_restore script
├── backend/
│   ├── db.js                       # Verified TLS pool & statement/lock/idle-tx timeouts
│   ├── index.js                    # Express gateway, CORS, security headers, ops & SSE
│   ├── migrations/                 # 001–003 SQL migrations + advisory-locked runner
│   ├── middleware/                 # authMiddleware, internalAuthMiddleware, rateLimiter
│   ├── routes/                     # auth, chat, channels, students, professors, courses,
│   │                               # classes, placements, recruiters, semesters
│   ├── services/                   # chatService, channelService, telegramService,
│   │                               # metrics, notifier, schemaEnsure (no runtime DDL)
│   ├── utils/                      # logger.js, memoryMonitor.js
│   ├── views/ops.html              # Admin SOC Telemetry Console
│   └── tests/                      # academicRoutes, channels, observability tests
├── ai-agent/
│   ├── auth.py                     # X-Internal-Key + stdlib HS256 JWT verification
│   ├── config.py                   # Fail-closed env validation
│   ├── main.py                     # FastAPI /ask, guardrails, callbacks & tracing
│   ├── core/agent_factory.py       # Per-role closure-bound tools & LangChain 1.x setup
│   ├── tools/                      # api_service, general, professor, student tools
│   ├── requirements.txt            # Pinned Python dependencies
│   └── test_main.py                # Unit tests against real langchain_core & FastAPI
├── frontend/
│   ├── scripts/build.js            # Cross-platform build (INLINE_RUNTIME_CHUNK=false)
│   ├── vercel.json                 # Strict CSP & security headers + SPA rewrites
│   └── src/
│       ├── App.js                  # Routes, ProtectedRoute, ErrorBoundary
│       ├── context/ThemeContext.js # Dark/light theme provider
│       ├── utils/                  # auth.js (JWT exp & drafts), http.js (X-Request-Id)
│       └── components/             # LoginPage, ChatPage, ChangePasswordModal,
│                                   # ErrorBoundary, ThemeToggle
├── .env.example                    # Master env template
├── backend/.env.example            # Backend env template
└── ai-agent/.env.example           # AI agent env template
```

---

## API Reference

### Public & Web-User Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/` | None | Basic liveness text |
| `GET` | `/api/health` | None | Shallow DB-free/LLM-free health probe |
| `POST` | `/api/auth/register` | None (`ALLOW_PUBLIC_REGISTER=true`) | Student-only self-registration (disabled by default) |
| `POST` | `/api/auth/login` | None | Verifies credentials, returns minimal HS256 JWT + user profile |
| `POST` | `/api/auth/change-password` | User JWT | Updates password, bumps `token_version`, revokes channels & tokens |
| `POST` | `/api/chat` | User JWT | Sends user query through circuit breaker & cap to AI agent |
| `POST` | `/api/channels/link-token` | User JWT | Generates one-time SHA-256-hashed Telegram deep-link token |
| `GET` | `/api/channels/linked` | User JWT | Lists linked messaging channels for the current user |
| `DELETE` | `/api/channels/linked/:platform` | User JWT | Unlinks a messaging channel for the current user |
| `POST` | `/api/channels/telegram/webhook` | `X-Telegram-Bot-Api-Secret-Token` | Deduplicated async Telegram webhook handler |

### Admin Observability Endpoints (`HEALTH_READY_SECRET` header or `ops_session` cookie)

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/ops` | Admin login page or live SOC Telemetry Console |
| `POST` | `/ops/login` | Exchanges `HEALTH_READY_SECRET` for `HttpOnly` `ops_session` cookie |
| `POST` | `/ops/logout` | Revokes `ops_session` `jti` server-side and clears cookie |
| `GET` | `/api/health/ready` | Deep PostgreSQL + FastAPI readiness probe |
| `GET` | `/api/metrics` | Rolling metrics, circuit breaker, pool, memory & active alerts JSON |
| `GET` | `/api/telemetry/stream` | Shared-broadcast SSE telemetry stream |

### Internal Academic Endpoints (`X-Internal-Key` + Scoped HS256 Bearer JWT + BOLA)

- `/api/students`: `GET /me`, `/me/schedule`, `/me/enrollments`, `/me/placements`, `/me/current-semester`, `/:id`, `/:id/schedule`, `/:id/enrollments`, `/:id/placements`
- `/api/professors`: `GET /me`, `/me/classes`, `/me/schedule`, `/:id/classes`, `/:id/schedule`
- `/api/classes`: `GET /:class_id/schedule`, `/:class_id/students` (professor ownership enforced)
- `/api/placements`: `GET /eligibility/:studentId`
- `/api/recruiters`: `GET /`, `/:id`, `/:id/placements`
- `/api/courses`: `GET /`, `/search?q=...`, `/:id`, `/classes/:class_id/schedule`
- `/api/semesters`: `GET /`, `/current`

---

## Installation & Setup

### Prerequisites
- **Node.js** `>= 20`
- **Python** `>= 3.11`
- **PostgreSQL** `>= 16` (local or Neon)
- **Azure OpenAI** deployment (required outside `test` mode)
- **Ollama** (optional, only if `ENABLE_LOCAL_LLM=true`)

### 1. Configure Environment Variables

Copy the templates and populate local `.env` files (never commit `.env` or credential files):

```bash
cp backend/.env.example backend/.env
cp ai-agent/.env.example ai-agent/.env
echo "REACT_APP_API_URL=http://localhost:3001" > frontend/.env
```

Required highlights:
- **Backend:** `DATABASE_URL`, `JWT_SECRET`, `INTERNAL_API_SECRET`, `AI_AGENT_URL`, `FRONTEND_URL`, `HEALTH_READY_SECRET` (optional: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, `TELEGRAM_WEBHOOK_SECRET`, `PUBLIC_BASE_URL`, `TRUST_PROXY_HOPS`, `ALERT_WEBHOOK_URL`, `REMEDIATION_WEBHOOK_URL`, `REMEDIATION_WEBHOOK_SECRET`).
- **AI Agent:** `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_DEPLOYMENT_NAME`, `AZURE_OPENAI_API_VERSION`, `NODE_API_BASE_URL`, `INTERNAL_API_SECRET`, `JWT_SECRET`.

### 2. Initialize Database & Run Migrations

```bash
psql "$DATABASE_URL" -f backend/db.sql
cd backend && DATABASE_URL="$DATABASE_URL" node migrations/run_migrations.js
# Optional dev-only sample seed (unique random per-user bcrypt passwords):
psql "$DATABASE_URL" -f backend/populate_db.sql
```

### 3. Run Services Locally

```bash
# Terminal 1 — AI Agent (http://127.0.0.1:8000)
cd ai-agent
python -m venv venv
source venv/bin/activate   # Windows: venv\Scripts\activate
pip install -r requirements.txt
python main.py

# Terminal 2 — Backend (http://localhost:3001)
cd backend
npm ci
npm start

# Terminal 3 — Frontend (http://localhost:3000)
cd frontend
npm ci
npm start
```

---

## Deployment, CI & Disaster Recovery

- **Container Image:** `Dockerfile` bundles Node.js 20 and Python 3.11 with `tini`, non-root `USER app`, `npm` removed from the runtime image, and a stdlib `HEALTHCHECK` against `/api/health`. `start.sh` respects `PORT` and `AI_AGENT_PORT` (default `8000`), waits for FastAPI `/health`, warns if generating an ephemeral single-container `INTERNAL_API_SECRET`, and gracefully drains and shuts down both services with `SIGKILL` fallback.
- **CI (`.github/workflows/ci.yml`):** Runs on pushes and PRs to `main` with `permissions: contents: read`:
  1. `backend`: `npm ci`, `npm test`, blocking `npm audit --omit=dev --audit-level=high`
  2. `frontend`: `npm ci`, `CI=true npm run build`, inline `<script>` CSP verification, blocking `npm audit --omit=dev --audit-level=high`
  3. `ai-agent`: `pip install -r requirements.txt`, `python -m unittest -v test_main.py`, blocking `pip-audit -r requirements.txt`
  4. `scripts`: `bash -n start.sh scripts/backup_db.sh scripts/restore_db.sh`
- **Database Backups:** Use `scripts/backup_db.sh` and perform periodic disposable restore drills with `scripts/restore_db.sh`.

---

## Testing & Verification

```bash
# Backend unit & integration tests
cd backend && npm test

# AI Agent unit tests
cd ai-agent && python -m unittest -v test_main.py

# Frontend unit tests & production build
cd frontend && CI=true npm test -- --watchAll=false && CI=true npm run build

# Shell script syntax checks
bash -n start.sh scripts/backup_db.sh scripts/restore_db.sh
```

---

## License & Security Disclaimer

- Never commit `.env`, `creds`, private keys, or database dump/seed files containing real credentials.
- Built for academic and institutional engineering use.

<div align="center">
  <sub>Built by <a href="https://github.com/AkashJ28">AkashJ28</a> • Campus Copilot Engineering</sub>
</div>
