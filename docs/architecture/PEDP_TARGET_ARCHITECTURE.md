# PEDP Target Architecture

**Repository:** `SandeepDwivedi0206/pedp`  
**Version:** 1.0 (Phase 0 Target Blueprint)  
**Date:** December 17, 2026

---

## 1. Architectural Guardrails & Design Principles

This target architecture evolves PEDP into a secure, deterministic, enterprise-ready Performance Engineering Platform while strictly obeying every architectural guardrail:

1. **Preserve the Existing Stack:** Keep **Node.js 22 + Express**, **React 18 + Vite + Chart.js 4**, **PostgreSQL 16**, **Redis 7 (optional)**, **Docker Compose**, and **Apache JMeter 5.6.3**.
2. **Enhance, Never Rewrite or Split:** No second application, no separate external orchestrator (no Airflow/Temporal/Kubernetes operator prerequisite), and no duplicate execution/reporting/monitoring modules.
3. **Preserve the Synthetic Billing SUT:** Keep `/api/claims`, `/api/payments`, `/api/reports/financial`, `seed.js`, and the controlled Bottleneck Lab intact and strictly isolated from platform control-plane tables.
4. **Single Real Load Engine (Apache JMeter):** Retire the in-process Node.js `fetch()` load generator; execute all interactive, CLI, and CI runs through isolated Apache JMeter 5.6.3 execution so SUT metrics are never distorted by load generation.
5. **Explicit Target Authorization & Zero-Trust SSRF Prevention:** Never allow load tests against arbitrary URLs. Enforce strict allowlist-based target authorization, DNS-pinned IP validation, redirect suppression, and per-environment execution ceilings (max VUs, max duration, max concurrency).
6. **Deterministic Metrics & Advisory AI Only:** Every KPI, SLA verdict, saturation knee, MAD outlier, and baseline regression remains 100% deterministic in `analysis/analyzer.js`. Optional LLM narratives (`analysis/narrative.js`) and JMX repair (`analysis/repair-agent.js`) remain strictly advisory, opt-in, cached, and validated against measured facts.

---

## 2. Target System Architecture

```mermaid
flowchart TB
    User["Performance Engineer / Stakeholder<br/>React 18 + Chart.js 4 Dashboard (:3000)"] --> Nginx["pedp-frontend<br/>nginx:1.27-alpine"]
    CI["GitHub Actions<br/>PR CI + Nightly Performance Gate"] --> Backend

    Nginx -->|"/api/* & /health<br/>X-Forwarded-For"| Backend["pedp-backend (UID 1000)<br/>Express API (:3001)"]

    subgraph ControlPlane["PEDP Control Plane (inside backend/src)"]
        Auth["adminAuth + Audit Repository<br/>(RBAC-ready + DB-persisted)"]
        Policy["security/targetPolicy.js<br/>Allowlist + DNS-Pinned SSRF Guard"]
        ExecSvc["testExecutionService.js<br/>Queue + State Machine + Heartbeat Recovery"]
        JMAdapter["jmeterProcessAdapter.js<br/>Isolated JMeter Worker Invoker"]
        JTLParser["jtlParserService.js<br/>Streaming Quote-Aware JTL Parser"]
        TelCap["telemetryCaptureService.js<br/>Run-Scoped App/DB/Cgroup Sampler"]
        BaseSvc["baselineService.js<br/>SLA Profiles & Baseline Governance"]
    end

    subgraph BillingSUT["Built-In Synthetic Billing SUT (Preserved Intact)"]
        BillingAPI["/api/claims · /api/payments · /api/reports/financial<br/>+ Bottleneck Middleware + Report Cache"]
    end

    Backend --> ControlPlane
    Backend --> BillingSUT

    ControlPlane --> PG[("pedp-postgres (PostgreSQL 16)<br/>─────────────────────<br/>Platform Schema: perf_* tables<br/>Billing Schema: claims, payments")]
    BillingSUT --> PG
    BillingSUT -.-> Redis[("pedp-redis<br/>--profile cache")]

    JMAdapter -->|"Ephemeral JMeter Execution<br/>(Non-Root UID 1000, -q secret props)"| JMeter["Apache JMeter 5.6.3<br/>Built-In 6 JMX Plans +<br/>Generated Parameterized Custom JMX"]
    JMeter -->|"Authorized Target Only<br/>X-PEDP-* Correlation Headers"| BillingSUT
    JMeter -.->|"Authorized Non-Prod Target Only"| AuthTarget["Authorized Staging / Perf App"]

    JMeter -->|"results.jtl + html-report/ + jmeter.log"| Artifacts[("Shared Artifact Volume<br/>./jmeter/results & ./reports<br/>(Consistent UID 1000 + TTL Retention)")]
    ControlPlane <--> Artifacts
    ControlPlane --> Analysis["analysis/ (Deterministic Core)<br/>analyzer.js · reportGenerator.js<br/>narrative.js (Cached Advisory LLM)"]

    Backend -.->|"dd-trace + DogStatsD"| DD["Datadog Agent<br/>(--profile datadog)<br/>Graceful Local Fallback"]
    JMeter -.->|"Datadog Backend Listener"| DD
```

---

## 3. Domain & Persistence Architecture (PostgreSQL)

Platform state moves out of volatile memory and ad-hoc flat files into PostgreSQL tables prefixed `perf_*`, cleanly separated from the synthetic Billing tables (`claims`, `payments`) and versioned via a lightweight, dependency-free SQL migration runner (`backend/src/db/migrate.js`, tracking applied migrations in `perf_schema_migrations`).

### 3.1 Core Platform Tables

| Table | Purpose | Key Columns & Constraints |
|---|---|---|
| `perf_schema_migrations` | Idempotent migration tracking | `version VARCHAR(32) PK`, `name`, `applied_at TIMESTAMPTZ` |
| `perf_applications` | Registered target applications | `id VARCHAR(64) PK`, `name`, `description`, `built_in BOOLEAN`, `owner_team`, `created_at`, `updated_at` |
| `perf_environments` | Environments per application (e.g., `local`, `staging`, `perf`) with explicit authorization & limits | `id VARCHAR(64) PK`, `app_id FK`, `env_name`, `base_url`, `health_path`, `authorized BOOLEAN DEFAULT false`, `authorized_by`, `authorized_at`, `max_users INT`, `max_duration_sec INT`, `max_rps INT`, `auth_header_ref VARCHAR(128)` (env-var reference or encrypted secret envelope — never returned raw), `endpoints_json JSONB` |
| `perf_sla_profiles` | Reusable deterministic SLA / requirement sets (replaces ad-hoc query strings) | `id VARCHAR(64) PK`, `name`, `app_id FK`, `scenario`, `thresholds_json JSONB`, `requirements_json JSONB`, `created_at` |
| `perf_test_runs` | Authoritative run ledger & state machine (`queued` → `validating` → `running` → `collecting` → `completed` / `failed` / `cancelled` / `interrupted`) | `run_id VARCHAR(80) PK`, `app_id FK`, `env_id FK`, `scenario`, `test_type`, `executor` (`jmeter-docker` / `jmeter-local` / `jmeter-cli`), `status`, `config_json JSONB`, `active_bottlenecks_json JSONB`, `worker_ref` (PID or container ID), `heartbeat_at TIMESTAMPTZ`, `started_at`, `ended_at`, `elapsed_sec`, `exit_code`, `summary_json JSONB`, `verdict`, `error_message`, `artifact_dir`, `has_html_report BOOLEAN`, `created_by` |
| `perf_run_telemetry_snapshots` | Run-scoped infrastructure & DB telemetry captured *during* execution | `id BIGSERIAL PK`, `run_id FK ON DELETE CASCADE`, `captured_at TIMESTAMPTZ`, `cpu_pct`, `cgroup_cpu_limit`, `rss_mb`, `heap_used_mb`, `cgroup_mem_used_pct`, `db_avg_query_ms`, `db_p95_query_ms`, `db_pool_total`, `db_pool_idle`, `db_pool_waiting`, `pg_active_backends`, `pg_cache_hit_pct` |
| `perf_baselines` | Governed regression baselines per `(app_id, env_id, scenario)` | `id BIGSERIAL PK`, `app_id FK`, `env_id FK`, `scenario`, `run_id FK`, `is_active BOOLEAN`, `tolerance_pct NUMERIC`, `promoted_by`, `promoted_at`, `notes` (partial unique index on active baseline per `(app_id, env_id, scenario)`) |
| `perf_report_cache` | Cached deterministic analysis & advisory narrative payloads keyed by `(run_id, sla_profile_hash, baseline_run_id)` | `cache_key VARCHAR(128) PK`, `run_id FK ON DELETE CASCADE`, `analysis_json JSONB`, `narrative_json JSONB`, `created_at` |
| `perf_audit_events` | Durable governance & security audit trail | `id BIGSERIAL PK`, `timestamp TIMESTAMPTZ`, `action`, `actor`, `ip`, `resource_type`, `resource_id`, `outcome`, `details_json JSONB` |

### 3.2 Filesystem Artifact Boundary

- **PostgreSQL** owns structured metadata, run state, summaries, telemetry time-series snapshots, SLA profiles, baselines, and audit logs.
- **Filesystem (`jmeter/results/<runId>/`, `reports/<runId>/`)** remains the store for large raw artifacts (`results.jtl`, `jmeter.log`, JMeter `html-report/`, generated executive HTML/CSV/JSON exports), with **non-root UID 1000 consistency** across `backend` and `jmeter` containers and configurable retention pruning (`PEDP_ARTIFACT_RETENTION_DAYS`, `PEDP_MAX_STORED_RUNS`).
- Existing CLI-generated runs on disk are automatically reconciled/indexed into `perf_test_runs` on startup and via a lightweight sync pass so CLI runs and UI runs appear seamlessly in one unified history.

---

## 4. Unified Execution & JMeter Process Management Architecture

### 4.1 Execution State Machine & Concurrency Queue

```mermaid
stateDiagram-v2
    [*] --> queued: POST /api/tests/runs (validated + authorized)
    queued --> validating: Worker slot acquired (DB advisory lock)
    validating --> running: Target health check passed + JMeter launched
    validating --> failed: Target unreachable / policy violation
    running --> collecting: JMeter exit 0 (or Safety Guard stop)
    running --> cancelling: POST /api/tests/runs/:runId/stop
    cancelling --> cancelled: JMeter stoptest / SIGTERM confirmed
    running --> failed: JMeter non-zero exit / timeout
    running --> interrupted: Backend crash / stale heartbeat on startup
    collecting --> completed: JTL streamed + summary + telemetry + report persisted
    collecting --> failed: Corrupt or missing JTL
```

### 4.2 JMeter Process Adapter (`backend/src/services/jmeterProcessAdapter.js`)

Replaces the in-process Node.js `fetch()` loop inside `testExecutionService.js` while keeping `testExecutionService.js` as the single execution facade:

- **Execution Modes (configured via `PEDP_JMETER_EXECUTION_MODE`):**
  1. **`local-binary` (recommended for containerized/VM single-node):** Runs `jmeter` via `child_process.spawn` (zero shell interpolation — `shell: false`, strict arg array) when JMeter is present in a dedicated worker container or local host.
  2. **`docker-worker` (default for Docker Compose):** Launches an ephemeral `pedp-jmeter` container with explicit `--user 1000:1000`, CPU/memory caps, `--network pedp-network`, and label `pedp.run_id=<runId>` for reliable cancellation and orphan detection.
  3. **`disabled` (CI/unit-test safe mode):** Disables interactive execution while preserving read/analysis/report APIs.
- **Custom Application JMX Synthesis:** For authorized custom applications (`built_in = false`), a deterministic template builder (`jmeter/scripts/build-custom-plan.js`) generates an ephemeral JMX plan inside the run's working directory containing parameterized `HTTPSamplerProxy`, `HeaderManager`, `ThroughputController` weights, and `ResponseAssertion`s — so custom apps benefit from the exact same JMeter engine, HTML Dashboard, and JTL pipeline as `sample-billing`.
- **No Secret Leakage on Argv:** All sensitive runtime properties (`DD_API_KEY`, custom target `Authorization` headers) are written to a run-scoped `0600` temporary `.properties` file passed via `jmeter -q <file>` and deleted in `finally` cleanup.
- **Concurrency & Queueing:**
  - Maximum concurrent runs enforced via PostgreSQL row-level locking (`SELECT ... FOR UPDATE SKIP LOCKED` / advisory lock), defaulting to `PEDP_MAX_CONCURRENT_RUNS=1` (configurable up to bounded ceiling) with a FIFO `queued` state instead of hard-failing every overlapping request.
  - Hard execution deadline (`duration + rampUp + gracePeriodSec`) triggers graceful JMeter stop (`stoptest.sh` / `SIGTERM`), escalating to `SIGKILL` after 15s.
- **Crash Recovery & Orphan Cleanup:**
  - Active runs update `perf_test_runs.heartbeat_at` every 5s.
  - On backend startup, `reconcileStaleRuns()` marks any `running`/`validating`/`collecting` rows with stale heartbeats as `interrupted`, terminates any surviving labeled JMeter child process/container, and cleans temporary `.properties` and `.jmx` files.
  - `server.js` `SIGTERM`/`SIGINT` handler gracefully cancels in-flight runs and flushes final status before closing the DB pool.

---

## 5. Target Authorization, SSRF Defense & Credential Governance

### 5.1 Defense-in-Depth Target Policy (`backend/src/security/targetPolicy.js`)

All target registrations (`POST/PUT /api/apps`), connectivity checks (`test-connection`), and test executions (`POST /api/tests/runs`) pass through a single mandatory policy gate:

1. **Deny-by-Default Hostname Allowlist (`PEDP_ALLOWED_TARGET_HOSTS`):**
   - Built-in `sample-billing` (`http://backend:3001` or `http://127.0.0.1:3001`) is pre-authorized.
   - Any additional target host MUST explicitly match an administrator-configured allowlist (exact hostname, domain suffix such as `*.staging.internal`, or explicit CIDR range configured via environment variable). Arbitrary public internet domains are rejected by default.
2. **DNS Resolution & IP-Range Validation (Anti-SSRF / Anti-DNS-Rebinding):**
   - Resolve target hostname via `dns.lookup(..., { all: true })` **before** every connection check and run start.
   - Always block: link-local & cloud metadata (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`), unspecified (`0.0.0.0/8`, `::/128`), multicast/reserved ranges, and internal PEDP infrastructure ports/services (`postgres`, `redis`, `datadog-agent`) unless explicitly allowlisted.
   - Block HTTP `3xx` redirects (`redirect: 'error'`) during `testAppConnection` so an allowlisted host cannot redirect into an internal metadata endpoint.
3. **Explicit Environment Authorization & Execution Ceilings:**
   - Every `perf_environments` row requires `authorized = true` plus bounded limits (`max_users`, `max_duration_sec`, `max_rps`). `validateStartRunInput()` enforces `min(requested, envLimit, globalHardLimit)`.
4. **Credential Handling:**
   - `GET /api/apps` requires authentication for sensitive details and **never returns raw header values** (returns `{ hasAuthHeader: true, maskedPreview: "Bearer ****...a1b2" }`).
   - Prefer environment-variable references (`env:STAGING_API_TOKEN`) for target auth headers; if stored in PostgreSQL, encrypt at rest with AES-256-GCM using `PEDP_SECRET_ENCRYPTION_KEY`.
5. **Authentication & Proxy Hygiene:**
   - Remove the hardcoded `"Use Local Dev Token"` button in production builds (`import.meta.env.DEV` guard only).
   - Refuse to start in `NODE_ENV=production` if `ADMIN_API_TOKEN` is unset or still equals `'pedp_local_admin_token'`.
   - Enable `app.set('trust proxy', 1)` (configurable via `TRUST_PROXY`) so rate limiting and audit logs record true client IPs behind Nginx.
   - Default `CORS_ORIGIN` to the configured frontend origin instead of `*` when deployed outside local dev.

---

## 6. Observability & Run-Scoped Telemetry Architecture

1. **Streaming JTL Parser (`backend/src/services/jtlParserService.js`):**
   - Replaces both `testExecutionService.parseJtlTimeSeries()` and dead `testRunService.parseJtlTimeSeries()`.
   - Uses `readline` streaming over `fs.createReadStream` (constant memory regardless of JTL size — handles multi-million-row endurance runs without blocking the event loop), quote-aware CSV parsing, adaptive bucket sizing (1s/2s/5s/15s), and emits a single canonical time-series schema including `bucket` (`+10s` / ISO timestamp), `offsetSec`, `timestamp`, `requests`, `throughputRps`, `avgResponseTimeMs`, `p95ResponseTimeMs`, `p99ResponseTimeMs`, `errorRatePct`, and `activeThreads`.
   - Shared with `analysis/reportGenerator.js` CLI so auto-generated JMeter reports include full time-series, saturation knee, and MAD spike detection.
2. **Run-Scoped Telemetry Sampler (`backend/src/services/telemetryCaptureService.js`):**
   - During active runs targeting `sample-billing` (or any target exposing a compatible metrics endpoint), samples CPU, cgroup-aware memory, Node.js heap/event-loop lag, `pg` pool state, and PostgreSQL engine stats (`pg_stat_activity`, `pg_stat_database` cache hit ratio) every 5s and writes rows to `perf_run_telemetry_snapshots`.
   - `analyzeRun` and `exportRunReport` use the **run's persisted telemetry summary** (peak/avg CPU, memory, DB P95, max pool waiting) instead of live current metrics — eliminating historical report contamination.
3. **Cgroup-Aware Container Resource Metrics:**
   - Enhance `backend/src/middleware/metrics.js` to read Linux cgroup v2 (`/sys/fs/cgroup/memory.max`, `memory.current`, `cpu.max`) with fallback to cgroup v1 and `os.*` on non-Linux hosts, so Docker CPU/memory percentages accurately reflect container limits (`1.0 vCPU / 512M`).
4. **Live Dashboard Chart Accuracy:**
   - Update `PerformanceTrendsSection.jsx` live mode to plot interval `throughputRps` and `errorRatePercent` (already computed by `metrics.js`), not cumulative totals.

---

## 7. Deterministic Analysis, Baseline Governance & Advisory AI Architecture

- **Single Source of Threshold Truth:** Export default thresholds exclusively from `analysis/analyzer.js` and expose them via `GET /api/tests/config/defaults` so backend, frontend, and CI gate always agree (`p95: 1000ms`, `p99: 2000ms`, `avg: 500ms`, `errorRate: 1.0%`, `dbP95: 250ms`, `cpu: 80%`, `mem: 85%`).
- **Persisted SLA Profiles & Baselines (`baselineService.js`):**
  - API endpoints for managing SLA requirement profiles (`GET/POST/PUT /api/tests/sla-profiles`) and promoting/demoting `PASS` runs as active baselines (`GET/POST /api/tests/baselines`), synchronized with `ci-gate.js`.
- **Report Idempotency & Narrative Caching:**
  - `GET /api/tests/runs/:runId/analysis` returns deterministic analysis immediately from `perf_report_cache` (or computes once without calling the LLM on every poll).
  - Advisory LLM narrative generation is **opt-in / cached per `(runId, slaHash, baselineId)`** and never triggered by dashboard auto-refresh polling (`metrics?.timestamp` removed from `BottleneckAnalysisSection` effect dependencies).
  - `GET /api/tests/runs/:runId/report` serves cached/on-demand rendered bytes without mutating disk on unauthenticated GETs; explicit `POST /api/tests/runs/:runId/reports` persists executive artifacts.
  - Section 2 of `reportGenerator.js` dynamically renders `run.applicationName`, `run.environment`, `run.target`, and active bottleneck/optimization state.

---

## 8. Target Module Mapping Summary

| Existing Module | Target Action | Target Responsibility |
|---|---|---|
| `backend/src/routes/testRunRoutes.js`, `testRunController.js`, `testRunService.js` | **Retire & Remove** | Eliminated; quote-aware CSV logic consolidated into `jtlParserService.js`. |
| `backend/src/services/appConfigService.js` | **Enhance** | Backed by `perf_applications` + `perf_environments` in Postgres; enforces `targetPolicy.js`; masks auth headers. |
| `backend/src/services/testExecutionService.js` | **Enhance** | Run queue, DB-backed state machine, delegates load execution to `jmeterProcessAdapter.js`, crash reconciliation. |
| `backend/src/controllers/testController.js` | **Enhance** | Uses run-scoped telemetry snapshots, cached analysis/narrative, single `analyzePerformance()` pass, read-only GET reports. |
| `backend/src/middleware/adminAuth.js` | **Enhance** | Persists audit events to `perf_audit_events`; enforces non-default token in production; `trust proxy` aware. |
| `backend/src/middleware/metrics.js` | **Enhance** | Adds cgroup v2/v1 container CPU & memory limits + event-loop lag metric. |
| `analysis/analyzer.js`, `reportGenerator.js`, `narrative.js` | **Enhance (Targeted)** | Fix `bucket` fallback (`bucket ?? offsetSec`), eliminate double `analyzePerformance()`, load JTL timeSeries in CLI mode, dynamic app metadata. |
| `jmeter/Dockerfile`, `run-test.sh`, `validate-jtl.js` | **Enhance** | Non-root UID 1000 user, `-q` properties file for secrets, strict health pre-check, persist full `config` & `appId` in `run-metadata.json`. |
| `frontend/src/components/*` | **Enhance** | Fix polling storm, remove hardcoded dev token in prod, fix live charts, display narrative/SLA/baseline/knee, hide Billing weights for custom apps. |
| **New Modules (6)** | **Introduce** | `targetPolicy.js`, `jmeterProcessAdapter.js`, `jtlParserService.js`, `telemetryCaptureService.js`, `baselineService.js`, `db/migrate.js` (+ SQL migrations & repositories). |
