# PEDP System Architecture

The **Performance Engineering Demo Platform (PEDP)** is a self-contained, containerized reference implementation demonstrating end-to-end performance testing, real-time observability, bottleneck simulation, database/caching optimization, and automated executive reporting.

> **Isolation & Data Safety Guarantee:** PEDP runs entirely inside a dedicated Docker bridge network (`pedp-network`) with 100% synthetic, deterministically generated data (`CLM-SYN-*`, `PAY-SYN-*`, `ACC-SYN-*`, `FND-SYN-*`, `PRV-SYN-*`, `BILL-*`). Zero real patient, client, or production credentials or records are ever accessed.

---

## 1. High-Level System Architecture

```mermaid
flowchart LR
    User["Stakeholder / Engineer<br/>Browser (localhost:3000)"] --> Nginx["React + Chart.js Dashboard<br/>frontend (nginx:1.27-alpine)"]
    Nginx -->|"/api/* & /health proxy"| API["Sample Billing API<br/>backend (Node.js 22 + Express)<br/>Port 3001"]

    JMeter["Apache JMeter 5.6.3<br/>jmeter (--profile jmeter)<br/>6 JMX Scenarios"] -->|"HTTP Load + X-PEDP-* Headers"| API
    JMeter -->|"Writes JTL + HTML + metadata"| Results[("jmeter/results/<runId>/")]
    JMeter -->|"Auto-generates HTML/JSON/CSV"| Reports[("reports/<runId>/")]

    API -->|"Parameterized SQL + pg_sleep"| PG[("PostgreSQL 16<br/>postgres:16-alpine<br/>10k Claims · 5k Payments")]
    API -->|"Optional TTL Cache"| Redis[("Redis 7<br/>--profile cache<br/>+ In-Memory Fallback")]
    API <-->|"Reads JTL / Runs Analysis"| Results
    API <-->|"Exports Executive Reports"| Reports
    API -->|"Shared Module"| Analysis["Analysis & Report Engine<br/>analysis/analyzer.js<br/>analysis/reportGenerator.js"]

    API -.->|"APM (dd-trace) + DogStatsD (hot-shots)"| DD["Datadog Agent<br/>--profile datadog<br/>(Optional; Local Fallback Default)"]
    JMeter -.->|"Datadog Backend Listener 1.0.0"| DD
    PG -.->|"PostgreSQL Integration"| DD
```

---

## 2. Container & Service Topology (`docker-compose.yml`)

| Service | Container Name | Image / Base | Profile | Port(s) | Responsibility |
|---------|---------------|--------------|---------|---------|----------------|
| `postgres` | `pedp-postgres` | `postgres:16-alpine` | Default | `5432` | Relational store (`claims`, `payments`, FK/check constraints, 8 B-tree/composite indexes) |
| `db-seeder` | `pedp-db-seeder` | `backend/Dockerfile` | Default (one-shot) | — | Idempotent batched synthetic seeder (10,000 claims + 5,000 payments) |
| `backend` | `pedp-backend` | `node:22-alpine` (non-root `node`) | Default | `3001` | Billing REST API, `/api/metrics`, `/api/tests/*`, `/api/admin/*`, Datadog APM/DogStatsD, Analysis & Reporting |
| `frontend` | `pedp-frontend` | `node:22-alpine` → `nginx:1.27-alpine` | Default | `3000→80` | React 18 + Chart.js dashboard + reverse proxy for `/api/` and `/health` |
| `jmeter` | `pedp-jmeter` | `node:20-alpine` + OpenJDK 17 + JMeter 5.6.3 | `jmeter` | — | Isolated load generator with Datadog Backend Listener 1.0.0, JTL validator, and auto-report hook |
| `datadog-agent` | `pedp-datadog-agent` | `gcr.io/datadoghq/agent:7` | `datadog` | `8125/udp`, `8126/tcp` | Optional APM traces, DogStatsD custom metrics, container & PostgreSQL monitoring |
| `redis` | `pedp-redis` | `redis:7-alpine` | `cache` | `6379` | Optional external cache for `GET /api/reports/financial` (automatic in-memory TTL fallback when omitted) |

---

## 3. Repository Modular Structure

```text
pedp/
├── backend/                  # Express REST API, metrics, test runner, bottleneck & cache services
│   ├── src/
│   │   ├── config/           # Environment parsing & defaults (env.js)
│   │   ├── controllers/      # claims, payments, reports, testController, bottleneckController
│   │   ├── db/               # pg Pool instrumentation, seed.js, syntheticGenerator.js
│   │   ├── middleware/       # metrics.js, bottleneckMiddleware.js, adminAuth.js, errorHandler.js
│   │   ├── monitoring/       # tracer.js (dd-trace), dogstatsd.js (hot-shots)
│   │   ├── routes/           # claimRoutes, paymentRoutes, reportRoutes, testRoutes, bottleneckRoutes
│   │   ├── services/         # claimService, paymentService, reportService, testExecutionService, bottleneckService, cacheService
│   │   └── validators/       # Strict request/query validation
│   └── tests/                # unit/ (37 tests) + integration/ (live stack tests)
├── frontend/                 # React 18 + Vite 6 + Chart.js 4 performance dashboard
│   ├── src/components/       # Sections A–F, Navbar, TestRunnerPanel, BottleneckControlsPanel
│   └── nginx.conf            # SPA routing + reverse proxy to backend:3001
├── database/init/            # 01_schema.sql, 02_indexes.sql
├── jmeter/                   # JMeter 5.6.3 Dockerfile, 6 JMX plans, CSV datasets, runner scripts
├── monitoring/datadog/       # datadog.yaml, postgres conf, 14-widget dashboard JSON, importer CLI
├── analysis/                 # analyzer.js, reportGenerator.js, test-analysis.js
├── reports/                  # Auto-generated & on-demand HTML, JSON, CSV executive reports
└── docs/                     # Enterprise architecture, setup, guides, demo script, roadmap
```

---

## 4. Security & Governance Boundaries

1. **Zero Hardcoded Secrets**: `DD_API_KEY`, `DD_APP_KEY`, `POSTGRES_PASSWORD`, and `ADMIN_API_TOKEN` are supplied exclusively via environment variables. Datadog Agent scrubs secrets via `datadog.yaml`.
2. **Protected Management Endpoints**: All mutating execution, bottleneck simulation, and optimization endpoints require a constant-time verified `X-PEDP-Admin-Token` header, strict request-rate limiting (`MANAGEMENT_RATE_LIMIT_MAX`), input bounds validation, and write to an in-memory audit log (`GET /api/tests/audit`).
3. **Production Safeguard for Bottlenecks**: All 5 bottleneck simulations default to **OFF** on startup, apply only to Billing API routes (`/api/claims`, `/api/payments`, `/api/reports` — never `/health`, `/api/metrics`, `/api/tests`, or `/api/admin`), and return **HTTP 403** if `NODE_ENV=production` without explicit `ENABLE_BOTTLENECK_SIMULATION=true`.
4. **No Shell Injection**: `testExecutionService` enforces a strict scenario allowlist (`smoke`, `load`, `stress`, `spike`, `endurance`, `billing-workflow`), singleton concurrency lock (HTTP 409), and executes loads directly in Node.js (never invoking shell commands with user input). Report asset serving validates resolved paths against directory traversal.
5. **Non-Root Runtime**: The backend container runs as the unprivileged `node` user (`USER node`), and Nginx serves static frontend assets cleanly without exposing backend internals directly unless mapped.

---

## 5. Observability & Data Integrity Principles

- **Measured Telemetry Only**: Every KPI shown in the React dashboard, JMeter summaries, and Executive Reports originates from real measured JTL files, live Express/PostgreSQL metrics, or live `EXPLAIN ANALYZE` output.
- **Evidence vs. Hypothesis Separation**: `analysis/analyzer.js` explicitly separates `observedMeasurement` (verified telemetry) from `Hypothesis (unverified root cause): ...` and includes concrete `recommendedVerification` steps.
- **Graceful Local Fallback**: When `DD_API_KEY` is unset, `tracer.js`, `dogstatsd.js`, and JMeter's Datadog listener cleanly report `local-fallback` mode with zero crashes, zero network errors, and full local dashboard visibility.
