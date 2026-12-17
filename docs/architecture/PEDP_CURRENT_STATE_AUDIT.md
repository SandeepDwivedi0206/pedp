# PEDP Current State Architecture Audit (Phase 0)

**Repository:** `SandeepDwivedi0206/pedp`  
**Audit Date:** December 17, 2026  
**Scope:** Complete repository audit — backend (`backend/`), frontend (`frontend/`), Apache JMeter framework (`jmeter/`), analysis & CI gate engine (`analysis/`), PostgreSQL schema (`database/`), Datadog observability (`monitoring/`), Docker Compose topology (`docker-compose.yml`), and GitHub Actions (`.github/workflows/`).

---

## 1. Executive Summary

The **Performance Engineering Demo Platform (PEDP)** is a well-structured, self-contained performance testing and observability demonstration platform built on **Node.js 22 + Express**, **React 18 + Vite + Chart.js 4**, **PostgreSQL 16**, **Apache JMeter 5.6.3**, **Redis 7 (optional)**, and **Datadog (with local fallback)**. Its synthetic Billing REST API (`claims`, `payments`, `reports/financial`), deterministic data seeder, controlled bottleneck simulation lab, 6 parameterized JMeter plans, and deterministic analysis/reporting engine provide a strong foundation.

However, this audit identified **seven foundational architectural gaps** that must be addressed before PEDP can operate as a reliable, secure, enterprise-grade standalone performance engineering platform:

1. **Split-Brain Execution Model:** The interactive Dashboard Test Runner (`backend/src/services/testExecutionService.js`) does **not** invoke Apache JMeter. It executes an in-process Node.js `fetch()` loop inside the same Node.js process as the Billing API, distorting CPU/memory/event-loop telemetry when testing `sample-billing`, ignoring JMX scenario profiles (stress stepping, spike bursts, safety threshold guard), and producing no JMeter HTML report.
2. **Severe Target Validation & SSRF Exposure:** `backend/src/services/appConfigService.js` allows registering arbitrary external or internal HTTP/HTTPS URLs with only three hardcoded cloud-metadata hostnames blocked. Combined with unauthenticated `GET /api/apps` exposing plaintext `headers` (including `Authorization` tokens) and unguarded redirects in `testAppConnection`, PEDP can currently be abused for SSRF, credential disclosure, and unauthorized load generation against arbitrary hosts.
3. **Zero Relational Persistence for Platform State:** PostgreSQL stores only the synthetic Billing domain (`claims`, `payments`). Performance test runs, target applications (`reports/app-targets.json`), audit logs (in-memory array capped at 200), active run locks (in-memory singleton `activeRunId`), SLA profiles, and baselines have no relational persistence, transactional integrity, or crash recovery.
4. **Live-vs-Historical Telemetry Corruption:** `GET /api/tests/runs/:runId/analysis` and `GET /api/tests/runs/:runId/report` attach the **current live** `metricsCollector`/`db.getDbMetrics()` snapshot to **historical** runs, and `BottleneckAnalysisSection.jsx` re-fetches `/analysis` on every 1.5s–3s dashboard poll (`metrics?.timestamp` dependency), causing synchronous JTL disk reads and repeated LLM API calls.
5. **Dual / Dead Code & Divergent JTL Parsing:** `backend/src/routes/testRunRoutes.js`, `testRunController.js`, and `testRunService.js` are completely unmounted dead duplicates of `testRoutes.js`/`testController.js`/`testExecutionService.js`, while `testExecutionService.parseJtlTimeSeries()` uses naive `split(',')` parsing and omits the `bucket` field expected by `analysis/analyzer.js`.
6. **Container UID & Artifact Permission Mismatch:** The JMeter container runs as `root` while the backend runs as `node` (UID 1000), resulting in filesystem ownership conflicts on shared bind mounts (`./jmeter/results`, `./reports`) currently papered over with `chmod 0o777`/`0o666` workarounds in `analysis/reportGenerator.js`.
7. **Missing PR CI & Fragile Unit Tests:** No CI workflow runs unit tests, analysis tests, or frontend builds on pull requests. `backend/tests/unit/tests-api.test.js` depends on gitignored local artifacts in `jmeter/results/` and will fail on any clean checkout.

---

## 2. Current Architecture & Module Dependency Map

### 2.1 Runtime Topology

```mermaid
flowchart TB
    Browser["Browser<br/>http://localhost:3000"] --> Nginx["pedp-frontend<br/>nginx:1.27-alpine<br/>React 18 + Chart.js 4"]
    Nginx -->|"/api/* & /health"| Backend["pedp-backend (UID 1000)<br/>Node.js 22 + Express :3001<br/>Billing API + Platform Control Plane<br/>+ In-Process Fetch Load Runner"]

    Backend -->|"pg Pool (max 20)"| PG[("pedp-postgres<br/>PostgreSQL 16<br/>claims & payments ONLY")]
    Backend -.->|"Optional TTL Cache"| Redis[("pedp-redis<br/>--profile cache")]
    Backend <-->|"fs.readFileSync / writeFileSync"| ResultsFS[("Host Bind Mount<br/>./jmeter/results/")]
    Backend <-->|"reports + app-targets.json"| ReportsFS[("Host Bind Mount<br/>./reports/")]
    Backend -->|"dynamic require()"| AnalysisFS["./analysis/ (mounted :ro)<br/>analyzer.js, reportGenerator.js, narrative.js"]
    Backend -.->|"Direct fetch() to arbitrary baseUrl"| ExternalTarget["Custom Registered Target App<br/>(Unrestricted HTTP/HTTPS)"]

    CLI["Operator / GitHub Actions<br/>run-test.ps1 / docker compose"] --> JMeter["pedp-jmeter (UID 0 / root)<br/>--profile jmeter<br/>JMeter 5.6.3 + OpenJDK 17 + Node 20"]
    JMeter -->|"HTTP Load (JMX)"| Backend
    JMeter -->|"JTL + HTML + run-metadata.json"| ResultsFS
    JMeter -->|"Auto executive reports"| ReportsFS

    Backend -.->|"dd-trace :8126 + DogStatsD :8125"| DD["pedp-datadog-agent<br/>--profile datadog"]
    JMeter -.->|"Datadog Backend Listener 1.0.0"| DD
    DD -.->|"PG Integration"| PG
```

### 2.2 Module Dependency Map

| Layer | Module / File | Direct Dependencies | Notes |
|---|---|---|---|
| **Entry & App** | `backend/src/server.js` | `monitoring/tracer`, `config/env`, `app`, `db/pool`, `middleware/metrics`, `monitoring/dogstatsd`, `services/cacheService` | Initializes tracer first, 5s history timer, 10s DogStatsD runtime reporter, graceful `SIGTERM`/`SIGINT` (does not cancel active load tests). |
| **Entry & App** | `backend/src/app.js` | `express`, `helmet`, `cors`, `morgan`, `config/env`, `routes/index`, `middleware/metrics`, `middleware/rateLimiter`, `middleware/errorHandler` | Global `CORS_ORIGIN=*`, optional rate limiter (default disabled). |
| **Routing** | `backend/src/routes/index.js` | `healthController`, `metricsRoutes`, `testRoutes`, `appConfigRoutes`, `bottleneckRoutes`, `claimRoutes`, `paymentRoutes`, `reportRoutes`, `bottleneckMiddleware` | **Does NOT mount `testRunRoutes.js`** (dead module). Applies `bottleneckMiddleware` only to Billing routes. |
| **Control Plane** | `backend/src/controllers/testController.js` | `config/env`, `db/pool`, `middleware/metrics`, `services/testExecutionService`, `middleware/adminAuth`, `analysis/analyzer`, `analysis/reportGenerator`, `analysis/narrative` | Dynamically `require()`s `analysis/*` via `config.jmeter.analysisDir`. |
| **Control Plane** | `backend/src/services/testExecutionService.js` | `fs`, `path`, `crypto`, `config/env`, `utils/errors`, `services/appConfigService` | Owns `SCENARIO_CATALOG`, disk run discovery, JTL parsing, run comparison, and **in-process Node.js `fetch()` runner**. |
| **Target Registry** | `backend/src/services/appConfigService.js` | `fs`, `path`, `crypto`, `config/env`, `utils/errors` | Persists custom apps to `${reportsDir}/app-targets.json`; executes `fetch()` for `testAppConnection`. |
| **Bottleneck Lab** | `backend/src/services/bottleneckService.js` | `crypto`, `config/env`, `db/pool`, `utils/errors` | In-memory simulation toggles (`slowDbQuery`, `artificialLatency`, `cpuBurn`, `errorInjection`, `dbPoolContention`) + live DDL (`CREATE/DROP INDEX`) + `EXPLAIN ANALYZE`. |
| **Caching** | `backend/src/services/cacheService.js` | `config/env`, `redis` (lazy) | Redis client with automatic bounded (500-key) in-memory TTL fallback for `/api/reports/financial`. |
| **Billing Domain** | `claimService`, `paymentService`, `reportService` | `db/pool`, `utils/errors`, `utils/mappers`, `validators/*` | Clean, parameterized SQL; `paymentService.createPayment` uses `FOR UPDATE` transaction. |
| **Dead Duplicate** | `testRunRoutes`, `testRunController`, `testRunService` | `config/env`, `utils/errors` | **Completely unused**; superseded by `testRoutes`/`testController`/`testExecutionService`. |
| **Analysis Engine** | `analysis/analyzer.js` | Zero external dependencies | Deterministic threshold checks, requirement compliance, baseline regression, MAD spike detection, saturation knee detection. |
| **Reporting** | `analysis/reportGenerator.js` | `fs`, `path`, `./analyzer`, `./narrative` | 14-section HTML, JSON, CSV report generator; dual CLI + library module. |
| **Advisory Narrative** | `analysis/narrative.js` | Zero external dependencies (Node `fetch`) | Deterministic fact-sheet builder, rule-based summary, optional OpenAI-compatible LLM with strict numeric/verdict validator and fallback. |
| **CI Gate & Repair** | `analysis/ci-gate.js`, `analysis/repair-agent.js` | `./analyzer`, `./narrative`, `child_process` (`repair-agent`) | Zero-dependency CLIs; `ci-gate.js` used in GitHub Actions; `repair-agent.js` is standalone CLI for LLM-assisted JMX path/method repair. |
| **JMeter Framework** | `jmeter/scripts/run-test.sh`, `run-test.ps1`, `validate-jtl.js`, `build-test-plans.js`, `generate-csv-data.js` | Docker, JMeter 5.6.3, OpenJDK 17, Node 20 | Isolated container execution, HTML dashboard generation, `run-metadata.json` writer, auto-report invocation. |
| **Frontend** | `frontend/src/App.jsx`, `api/client.js`, 9 components | React 18, Chart.js 4, `react-chartjs-2` | Single-page dashboard with 8 sidebar tabs, live HUD, 1.5s/3s polling loop, Nginx reverse proxy. |

---

## 3. Existing Feature Inventory

| Capability Area | Feature | Status | Evidence / Implementation Location |
|---|---|---|---|
| **Synthetic Billing SUT** | Claims CRUD, filtering, pagination, sorting | **Implemented** | `claimRoutes.js`, `claimController.js`, `claimService.js`, `claimValidator.js` |
| **Synthetic Billing SUT** | Transactional payment processing with `FOR UPDATE` & claim status transitions | **Implemented** | `paymentService.js`, `db/pool.js` (`withTransaction`) |
| **Synthetic Billing SUT** | Financial aggregation report with optional Redis/in-memory TTL cache | **Implemented** | `reportService.js`, `reportController.js`, `cacheService.js` |
| **Synthetic Billing SUT** | Deterministic 10k claims / 5k payments seeder + 8 indexes | **Implemented** | `backend/src/db/seed.js`, `database/init/01_schema.sql`, `02_indexes.sql` |
| **Target Management** | Target application registry UI & REST CRUD | **Partially Implemented** | `appConfigService.js`, `AppConfigPanel.jsx` — lacks environments, authorization policy, SSRF protection, secret encryption, DB storage |
| **Target Management** | Target connectivity pre-check (`test-connection`) | **Partially Implemented** | `appConfigService.testAppConnection()` — no redirect blocking, no DNS/IP policy enforcement |
| **JMeter Framework** | 6 parameterized JMX plans (`smoke`, `load`, `stress`, `spike`, `endurance`, `billing-workflow`) | **Implemented** | `jmeter/test-plans/*.jmx`, `jmeter/scripts/build-test-plans.js` |
| **JMeter Framework** | Stress Breaking-Point Safety Threshold Guard (Groovy JSR223) | **Implemented (CLI only)** | `build-test-plans.js` lines 440–492 — not honored by dashboard runner |
| **JMeter Framework** | Synthetic CSV dataset generator & JMeter HTML Dashboard | **Implemented (CLI only)** | `generate-csv-data.js`, `run-test.sh` (`-e -o`) |
| **Execution Orchestration** | Dashboard-triggered test execution & cancellation | **Partially Implemented** | `testExecutionService.js` — runs in-process `fetch()` instead of JMeter; no queue; in-memory state lost on restart |
| **Execution Orchestration** | JMeter process spawning / container lifecycle from Backend API | **Missing** | Backend has no JMeter process/container adapter; UI only prints a copy-paste PowerShell command |
| **Execution Orchestration** | Run persistence, crash recovery, orphan cleanup, artifact retention | **Missing** | Filesystem-only `jmeter/results/<runId>/`; no DB table, no reconciliation, no TTL cleanup |
| **Bottleneck Lab** | 5 controlled simulations + real PostgreSQL index toggle + `EXPLAIN ANALYZE` + report cache toggle | **Implemented** | `bottleneckService.js`, `bottleneckMiddleware.js`, `BottleneckControlsPanel.jsx` |
| **Telemetry & Monitoring** | Live HTTP/process/DB pool metrics (`/api/metrics`) & 5s rolling history | **Implemented** | `middleware/metrics.js`, `db/pool.js`, `metricsController.js` |
| **Telemetry & Monitoring** | Datadog APM (`dd-trace`), DogStatsD (`hot-shots`), PG check, 14-widget dashboard, local fallback | **Implemented** | `monitoring/tracer.js`, `dogstatsd.js`, `monitoring/datadog/*` |
| **Telemetry & Monitoring** | Run-scoped infrastructure telemetry correlation | **Missing** | Historical runs have no captured infra timeline; live metrics are incorrectly attached to historical reports |
| **Analysis Engine** | Deterministic thresholds, SLA requirements, baseline comparison, saturation knee, MAD latency spikes | **Implemented** | `analysis/analyzer.js` (minor field-name bug `bucket` vs `offsetSec` breaks knee/spike labels) |
| **Analysis Engine** | Advisory narrative (rule-based + optional validated LLM) | **Implemented (UI gap)** | `analysis/narrative.js` — returned by API and reports, not rendered in React dashboard |
| **Reporting** | 14-section HTML, JSON, CSV executive reports | **Implemented** | `analysis/reportGenerator.js` — CLI auto-run lacks JTL timeSeries; custom app metadata hardcoded |
| **CI/CD & Automation** | Nightly/manual CI Performance Gate with baseline promotion | **Implemented** | `.github/workflows/performance-gate.yml`, `analysis/ci-gate.js`, `performance/requirements.json` |
| **CI/CD & Automation** | PR unit/integration/lint/frontend-build CI workflow | **Missing** | No PR/push workflow exists |
| **Script Repair** | Guardrailed LLM JMX path/method repair CLI | **Implemented (CLI only)** | `analysis/repair-agent.js` — standalone CLI, not integrated into API/UI |

---

## 4. End-to-End Performance Test Lifecycle Trace

PEDP currently has **two completely divergent execution paths** that share only the filesystem directory `jmeter/results/<runId>/` and the downstream `analysis/` engine.

### 4.1 Execution Lifecycle Diagram

```mermaid
sequenceDiagram
    autonumber
    actor User as Engineer / CI
    participant UI as React Dashboard
    participant API as Backend API (:3001)
    participant AppReg as appConfigService<br/>(app-targets.json)
    participant Runner as testExecutionService<br/>(In-Process fetch Loop)
    participant JMeter as pedp-jmeter Container<br/>(CLI / CI Only)
    participant SUT as Target App<br/>(Billing API or Custom)
    participant FS as Disk Mounts<br/>(jmeter/results & reports)
    participant Engine as analysis/*<br/>(analyzer + narrative + reportGen)

    rect rgb(30, 41, 59)
        Note over User,FS: Path A — Interactive Dashboard Execution (NO JMeter)
        User->>UI: Select Target App + Scenario + Params
        UI->>API: POST /api/tests/runs (X-PEDP-Admin-Token)
        API->>AppReg: getAppById(appId)
        API->>Runner: startManagedRun() [in-memory singleton lock]
        API-->>UI: 202 Accepted (runId, status=queued)
        loop Async Worker Coroutines (inside backend Node.js process)
            Runner->>SUT: fetch() HTTP requests (X-PEDP-* headers)
            SUT-->>Runner: Response (in-memory samples[])
            UI->>API: Poll /health, /api/metrics, /api/tests/runs (1.5s)
        end
        Runner->>FS: Write synthetic results.jtl + run-metadata.json (no HTML report)
    end

    rect rgb(23, 37, 84)
        Note over User,FS: Path B — Isolated Apache JMeter Execution (CLI / GitHub Actions)
        User->>JMeter: docker compose --profile jmeter run jmeter <scenario>
        JMeter->>SUT: GET /health (warn-only precheck)
        JMeter->>SUT: JMeter 5.6.3 ThreadGroups (JMX + CSV datasets + Safety Guard)
        JMeter->>FS: Write results.jtl + html-report/ + jmeter.log
        JMeter->>FS: validate-jtl.js -> run-metadata.json (no config/appId)
        JMeter->>Engine: reportGenerator.js --run-dir (NO JTL timeSeries loaded)
        Engine->>FS: Write reports/<runId>/* (UID 0 + chmod 0666)
    end

    rect rgb(20, 45, 35)
        Note over User,Engine: Shared Analysis & Reporting (Read Path)
        UI->>API: GET /api/tests/runs/:runId/analysis (re-triggered every 1.5-3s!)
        API->>FS: Sync readFileSync(run-metadata.json + results.jtl)
        API->>Engine: analyzePerformance(run + CURRENT LIVE infraSnapshot)
        API->>Engine: generateNarrative() [calls LLM if configured]
        Engine-->>API: verdict + findings + narrative
        API-->>UI: JSON response (UI ignores narrative/requirements/knee)
    end
```

### 4.2 Stage-by-Stage Trace

1. **Application & Environment Selection:**
   - Dashboard loads `GET /api/apps` (`appConfigService.listApps()`), returning built-in `sample-billing` plus custom apps from `reports/app-targets.json`.
   - There is **no first-class Environment entity** (e.g., `dev`, `qa`, `staging`, `perf`) — only a single `baseUrl` string per app and a global `DD_ENV` env var.
   - JMeter CLI completely bypasses `appConfigService` and accepts raw `TARGET_PROTOCOL`, `TARGET_HOST`, `TARGET_PORT` env vars.

2. **Scenario Selection & Configuration:**
   - Six scenarios (`smoke`, `load`, `stress`, `spike`, `endurance`, `billing-workflow`) are defined statically in `testExecutionService.SCENARIO_CATALOG` and mirrored in `run-test.sh`'s `case` allowlist.
   - Dashboard `TestRunnerPanel.jsx` clamps defaults to UI limits (`users <= 100`, `duration <= 300s`) and sends `workload` weights (`claimRead`, `claimWrite`, etc.) even when a custom app is selected (where weights are silently ignored in favor of `targetApp.endpoints[].weight`).
   - Stress multi-stage parameters (`STAGE1_USERS..STAGE4_USERS`, `STAGE*_DELAY`), Spike burst parameters (`BASE_USERS`, `SPIKE_USERS`), and Safety Guard limits (`MAX_ERROR_RATE_PCT`, `MAX_AVG_LATENCY_MS`) are **only configurable via JMeter CLI**, not via the API or UI.

3. **Test Validation:**
   - `validateStartRunInput()` validates `scenario`, integer bounds (`users 1–100`, `rampUp 1–120`, `duration 5–300`, `thinkTimeMs 0–5000`), and `appId` existence.
   - **Missing validations:** No pre-run target reachability gate (JMeter `run-test.sh` logs a warning and proceeds anyway), no target authorization check, no aggregate load budget / RPS cap, no validation that `rampUp <= duration`, and no validation that custom app endpoints have positive total weight or safe URLs.

4. **Execution:**
   - **Dashboard path (`testExecutionService.js` lines 609–745):** Runs `params.users` async IIFEs inside `setImmediate()` within the Express backend process. All samples are pushed into an unbounded in-memory `samples[]` array. For `paymentWrite`, two sequential HTTP calls (`POST /api/claims` + `POST /api/payments`) are measured as a single `POST /api/payments` sample, skewing latency metrics.
   - **JMeter CLI path (`run-test.sh`):** Launches `jmeter -n -t <jmx> -l results.jtl -j jmeter.log -e -o html-report` in an ephemeral container.

5. **JMeter Process Management:**
   - **Not implemented in the backend.** `testExecutionService.js` never spawns or communicates with JMeter (`pedp-jmeter`), has no PID/container tracking, no stdout/stderr streaming, and no process supervision.

6. **JTL Collection & Parsing:**
   - JMeter writes standard 17-column CSV JTL (`user.properties`) and generates `html-report/statistics.json`. `validate-jtl.js` reads `statistics.json` to populate `run-metadata.json` (`summary`), omitting `config` and `appId`.
   - Dashboard runner synthesizes a CSV JTL at run completion (lines 717–724) using unescaped template interpolation `${s.label}`, which breaks CSV column alignment if a custom endpoint label contains a comma.
   - `testExecutionService.parseJtlTimeSeries()` (active) loads the entire JTL file synchronously via `fs.readFileSync`, splits lines with naive `lines[i].split(',')` (corrupting quoted fields with commas), uses a fixed 2000ms bucket, and emits `{ timestamp, offsetSec, ... }` without `bucket`. Meanwhile, dead `testRunService.parseJtlTimeSeries()` implements proper quote-aware CSV parsing and adaptive bucketing (1s/2s/5s/15s).

7. **Application & Infrastructure Telemetry:**
   - `middleware/metrics.js` captures in-memory rolling HTTP metrics (last 1,000 samples per endpoint, 120 5-second history points = 10 minutes), process CPU via `process.cpuUsage()` divided by `os.cpus().length` (host cores, not Docker CPU quota!), and `os.totalmem()`/`os.freemem()` (host memory, not cgroup container limit!).
   - `db/pool.js` instruments `query()` and `withTransaction()` with `hrtime.bigint()`, retaining last 2,000 query durations and exposing `pg` pool counts (`totalCount`, `idleCount`, `waitingCount`).
   - **Critical Gap:** No telemetry snapshot is persisted with a completed run. Instead, `testController.js` calls `buildCurrentInfraSnapshot()` at read/export time and injects live metrics into historical runs.

8. **Performance Analysis:**
   - `analysis/analyzer.js` deterministically evaluates: overall P95/P99/Error thresholds, top-3 slow/failing endpoints, first-half vs second-half time-series trends, infra snapshot checks, formal SLA requirement compliance (`PASS`/`FAIL`/`NOT_MEASURED`), same-scenario baseline regressions, saturation knee detection, and MAD outlier latency spikes.
   - Every non-pass finding strictly separates `observedMeasurement` from `Hypothesis (unverified root cause): ...` and provides `recommendedVerification`.
   - **Bugs found:** `detectSaturationKnee()` and `detectLatencySpikes()` read `point.bucket` (always `undefined` for real JTL runs from `testExecutionService.js`), printing `"bucket N/A"`. Threshold defaults diverge across `config/env.js` (`dbQueryP95Ms: 200`, no `p99`), `analyzer.js` (`p99: 2000`, `dbQueryP95Ms: 250`), and `BottleneckAnalysisSection.jsx` (`p99: 2500`).

9. **Baseline Comparison:**
   - Two separate comparison mechanisms exist:
     1. `testExecutionService.compareRuns(baselineId, candidateId)` (`GET /api/tests/compare`) — computes raw deltas (`before`, `after`, `diff`, `percentChange`) without scenario comparability checks or direction/regression verdicts.
     2. `analyzer.compareWithBaseline(run, baselineRun, { tolerancePct })` — enforces same-scenario comparability and flags regressions beyond tolerance; used by `/analysis`, `/report`, and `ci-gate.js`.
   - Formal baselines exist only as optional git-committed JSON files (`performance/baselines/<scenario>.json`) promoted via `ci-gate.js --write-baseline`. There is no API or UI workflow to designate, version, or manage approved baselines per application/environment/scenario.

10. **Report Generation:**
    - `analysis/reportGenerator.js` produces 14-section HTML, JSON, and CSV reports plus optional validated executive narrative (`analysis/narrative.js`).
    - When invoked via `GET /api/tests/runs/:runId/report`, the HTTP `GET` handler synchronously writes files to `reports/<runId>/`, executes `analyzePerformance()` **twice** (inside `generateReportsWithNarrative` and `generateAllReports`), invokes the LLM on every request without caching, and hardcodes `Sample Billing REST API` in Section 2 even for custom apps.
    - When invoked via `run-test.sh` CLI, `reportGenerator.js` reads only `run-metadata.json` without `results.jtl`, skipping all time-series analyses.

---

## 5. Deep-Dive Domain Assessments

### 5.1 Database & Persistence Assessment

- **Current Schema (`database/init/01_schema.sql`, `02_indexes.sql`):** Contains only two tables (`claims`, `payments`) and 13 indexes (8 toggled by `bottleneckService` + 5 permanent: `idx_claims_status`, `idx_claims_created_at`, `idx_payments_claim_id`, `idx_payments_status`, plus PK/unique indexes).
- **Schema Migration Strategy:** None. SQL files run only once on fresh Postgres volume initialization via `/docker-entrypoint-initdb.d`. Existing volumes never receive schema updates automatically.
- **Platform State Storage Gaps:**
  - **Runs:** Filesystem directories (`jmeter/results/<runId>/run-metadata.json`). Listing runs (`GET /api/tests/runs`) performs synchronous `readdirSync` + `readFileSync` + `JSON.parse` on every directory on every 1.5s–3s poll! (Observed response size already ~60 KB and ~65–96ms latency with just 23 local runs.)
  - **Target Apps:** Plaintext JSON file inside the `reports/` output folder (`reports/app-targets.json`), cached in-process (`customAppsCache`), non-atomic writes (`writeFileSync`), silently swallowing write errors.
  - **Audit Log:** Volatile in-memory array (`auditLog`, max 200 entries) in `middleware/adminAuth.js`, lost on every container restart.
  - **Baselines & SLA Requirements:** File-only (`performance/requirements.json`, `performance/baselines/*.json`), not queryable or manageable via API/UI.
  - **Bottleneck State:** Volatile in-memory singleton in `bottleneckService.js` (appropriate for demo-only fault injection, though not recorded in run metadata so historical runs don't record which simulations/indexes/cache settings were active during the test!).

### 5.2 JMeter Integration & Process Management Assessment

- **Strengths:** Clean `jmeter/Dockerfile` (JMeter 5.6.3, OpenJDK 17, official Datadog Backend Listener 1.0.0), deterministic programmatic JMX builder (`build-test-plans.js`), CRLF-safe entrypoint wrapper, parameterized `__P(...)` properties, proper `ResponseAssertion` and `JSONPostProcessor` correlation, and Groovy `Safety Threshold Guard` on stress plans.
- **Critical Gaps:**
  - **Disconnected from Backend & UI:** Backend never invokes JMeter. Users clicking "Start Interactive Load Test" execute an un-isolated Node.js `fetch()` loop instead of JMeter.
  - **No Dynamic JMX Generation for Custom Apps:** All 6 JMX plans hardcode Billing API samplers (`/api/claims`, `/api/payments`, `/api/reports/financial`). Custom applications registered in `AppConfigPanel` cannot be tested via JMeter at all.
  - **Root Container Execution:** `jmeter/Dockerfile` lacks a `USER` directive and runs as UID 0, causing bind-mount permission errors for the UID 1000 backend container.
  - **Secret Leakage on CLI Argv:** `run-test.sh` line 189 passes `"-JDD_API_KEY=${DD_API_KEY}"` on the JVM command line (visible in process listings).
  - **Incomplete Metadata Capture:** `validate-jtl.js` does not persist test parameters (`USERS`, `RAMP_UP`, `DURATION`, `THINK_TIME_MS`, stage configs), `appId`, `environment`, or active bottleneck/optimization state into `run-metadata.json`.
  - **Soft Health Check:** `run-test.sh` line 173 prints a warning if `/health` fails and proceeds to hammer an unreachable target anyway.

### 5.3 Execution Concurrency, Failure Recovery, Cancellation & Cleanup Assessment

- **Concurrency:** Enforced solely via an in-memory variable `let activeRunId = null` in `testExecutionService.js`. This does not coordinate with CLI JMeter runs, does not survive process restarts, does not support multi-replica backends, and has no FIFO queue (returns immediate `409 Conflict`).
- **Cancellation:** `stopManagedRun()` triggers `AbortController.abort()`, which cleanly aborts in-flight `fetch()` calls, **but** workers waiting in `setTimeout` (for `rampUp` delay lines 633–635 or `thinkTimeMs` lines 690–693) do **not** listen to `abortController.signal`! A cancelled run with a 60s ramp-up remains "running" until all ramp-up timers expire, blocking new runs and leaking active lock state.
- **Failure Recovery & Graceful Shutdown:** `server.js` `shutdown()` closes HTTP, Redis, DogStatsD, and DB pool without aborting or marking active runs as interrupted. A crash or container restart leaves no record of in-flight runs; if JMeter processes were spawned externally, orphaned containers/processes would continue generating load indefinitely.
- **Cleanup & Retention:** Zero cleanup policies exist. `jmeter/results/` and `reports/` grow unboundedly. Load tests writing synthetic claims/payments (`POST /api/claims`, `POST /api/payments`) continuously grow PostgreSQL tables across repeated runs without any reset/cleanup hook or dataset cardinality control.

### 5.4 Observability Assessment

- **Strengths:** Clean `local-fallback` architecture; `dd-trace` loaded before Express/`pg`; consistent `X-PEDP-Scenario`, `X-PEDP-Test-Type`, `X-PEDP-Run-Id` span tags; DogStatsD custom metrics (`pedp.http.*`, `pedp.db.*`, `pedp.process.*`); ready-to-import 14-widget Datadog dashboard JSON; `EXPLAIN ANALYZE` visibility in `/api/admin/optimizations`.
- **Weaknesses & Inaccuracies:**
  - **Container-Blind CPU & Memory Metrics:** `metrics.js` computes CPU against `os.cpus().length` (all host cores) and memory against `os.totalmem()`/`os.freemem()` (host RAM) rather than Linux cgroup v1/v2 container limits (`cpus: "1.0"`, `memory: 512M` in `docker-compose.yml`). In Docker, memory warning thresholds (85%) reflect the developer laptop/VM host, not the container!
  - **Self-Measurement Distortion:** When running dashboard load tests against `sample-billing`, `metrics.js` counts the load generator's own CPU/heap/event-loop overhead as SUT utilization.
  - **No Run-Scoped Telemetry Timeline:** Infra metrics (`cpuPercent`, `rssMb`, `dbP95QueryMs`, `dbPoolWaitingCount`) are not sampled and persisted per run; historical reports get contaminated by current live metrics.
  - **Missing PostgreSQL Engine Telemetry:** Only client-side `pg` query timings and pool counts are collected locally; `pg_stat_database`, `pg_stat_activity`, cache hit ratio, lock waits, and slow queries are unavailable in local-fallback mode (only partially via optional Datadog PG agent check).
  - **Frontend Live Chart Mislabeling:** `PerformanceTrendsSection.jsx` plots cumulative `totalRequests` under "Throughput Over Time" and cumulative `errorCount` under "Error Rate Over Time" in Live Backend mode, despite `metrics.js` already recording interval `throughputRps` and `errorRatePercent`.

### 5.5 Security Assessment

| Area | Current State | Severity | Findings |
|---|---|---|---|
| **SSRF & Arbitrary Load Generation** | `appConfigService.js` lines 17–21, 95–107, 248–283 | **CRITICAL** | Only 3 cloud metadata hostnames blocked (`169.254.169.254`, `metadata.google.internal`, `metadata.goog`). Any public internet domain, RFC1918 private IP (`10/8`, `172.16/12`, `192.168/16`), loopback/IPv6 (`::1`, `0.0.0.0`, `127.0.0.1`), hex/decimal IP, DNS rebinding target, or internal Docker service (`postgres:5432`, `redis:6379`, `datadog-agent:8126`) can be registered and flood-tested. `testAppConnection` follows HTTP redirects by default. |
| **Credential Disclosure** | `appConfigRoutes.js` line 8; `appConfigService.js` lines 66–75, 183–185 | **CRITICAL** | `GET /api/apps` is **unauthenticated** and returns full `headers` (including `Authorization: Bearer ...` secrets) in plaintext JSON. Secrets are also persisted in plaintext in `reports/app-targets.json` (world-writable report mount). |
| **Authentication & Token Exposure** | `adminAuth.js`, `config/env.js`, `Navbar.jsx` lines 106–112 | **HIGH** | Static shared admin token defaults to `'pedp_local_admin_token'`; `Navbar.jsx` exposes a one-click **"Use Local Dev Token"** button hardcoding that token in the client bundle; token stored in `sessionStorage`; no RBAC/user identity/expiration. |
| **CORS & Proxy Trust** | `app.js` line 16; `adminAuth.js` line 63 | **MEDIUM** | `CORS_ORIGIN=*` default; Express `trust proxy` not configured, so behind Nginx (`frontend/nginx.conf`), `req.ip` resolves to the Nginx container IP, making per-IP rate limiting and audit IP logging ineffective. |
| **JMeter Secret Handling & Privileges** | `run-test.sh` line 189; `jmeter/Dockerfile`; `reportGenerator.js` lines 515–529 | **MEDIUM** | `DD_API_KEY` passed on CLI argv; JMeter container runs as `root`; reports written with `0o777`/`0o666` permissions. |
| **HTTP GET Side Effects & CSP Removal** | `testController.js` lines 153, 183, 249 | **MEDIUM** | `GET /api/tests/runs/:runId/report` mutates disk and can trigger outbound LLM calls (cost/DoS amplification on unauthenticated GET). `res.removeHeader('Content-Security-Policy')` applied to both JMeter HTML and custom executive HTML reports. |
| **Script-Repair Subprocess Execution** | `analysis/repair-agent.js` line 433 | **LOW (CLI-only)** | `spawnSync(command, { shell: true })` executes caller-supplied `--verify-cmd`. Safe as a local developer CLI, but must **never** be exposed over an HTTP API without strict command allowlisting. |

### 5.6 Scalability & Concurrency Assessment

- **Synchronous Disk I/O on Event Loop:** `testExecutionService.listDiskRuns()`, `getRunById()`, and `parseJtlTimeSeries()` use `fs.readdirSync`, `fs.readFileSync`, and `fs.writeFileSync` inside Express request handlers. A 50 MB JTL file from a 30-minute endurance run will block the Node.js event loop for seconds and spike heap usage, starving concurrent Billing API requests and dashboard polls.
- **Polling Amplification:** Each open browser tab polls 3 endpoints every 1.5s–3s (`/health`, `/api/metrics`, `/api/tests/runs`), PLUS `BottleneckAnalysisSection` triggers `GET /api/tests/runs/:runId/analysis` on every `metrics.timestamp` change — re-reading JTL from disk and potentially invoking an external LLM every 1.5s–3s per viewer!
- **In-Memory Sample Accumulation:** `startManagedRun()` keeps every request sample in `samples[]` in RAM for the entire duration of the run; `parseJtlTimeSeries()` keeps all durations per bucket in RAM.
- **Unbounded Synthetic Data Growth:** Running load/stress tests continuously inserts synthetic rows into `claims` and `payments` without cleanup or table reset, causing non-deterministic query performance drift across sequential test runs.
- **Single-Instance Coupling:** Control plane, Billing SUT, metrics collector, cache fallback, audit log, and run lock all live inside one single-process `pedp-backend` container, preventing horizontal scaling of the SUT or isolated load generation.

### 5.7 Testing & CI/CD Assessment

**Observed Local Verification Baseline (executed read-only during audit):**

| Suite | Command | Result | Coverage Assessment |
|---|---|---|---|
| Backend Unit & API | `npm --prefix backend test` | **39/39 passed** | Covers Billing CRUD/validators, metrics collector, Datadog fallback, bottlenecks/cache, and basic `/api/tests/*` read/validation endpoints. |
| JMeter Framework | `node --test jmeter/scripts/test-jmeter-framework.js` | **4/4 passed** | Validates XML structure of 6 JMX files, CSV data format, `validate-jtl.js` statistics transform. |
| Analysis & Reporting | `node analysis/test-analysis.js` | **10/10 passed** | Strong coverage of thresholds, requirements, baselines, saturation knee, MAD spikes, 14-section reports. |
| CI Performance Gate | `node analysis/test-ci-gate.js` | **10/10 passed** | Strong coverage of CLI parsing, PASS/WARN/FAIL exit codes, baseline promotion, Markdown summary. |
| Narrative Layer | `node analysis/test-narrative.js` | **14/14 passed** | Strong coverage of fact sheet, numeric/verdict validation, LLM fallback. |
| Script-Repair Agent | `node analysis/test-repair-agent.js` | **14/14 passed** | Strong coverage of JTL diagnosis, edit allowlist, XML structure check, backup/apply guard. |
| Live Integration | `npm --prefix backend run test:integration` | Not run (requires Docker stack) | Covers Billing API lifecycle + seed counts + `/api/metrics`. |
| Frontend | None | **0 tests** | No Vitest/Jest/React Testing Library tests, no ESLint, no build check in CI. |

**Critical Testing & CI Gaps:**
1. **Clean-Checkout Failure Bug:** `backend/tests/unit/tests-api.test.js` lines 20 & 41 assert `res.body.total >= 1` and `listRes.body.data.length >= 2` against the real `jmeter/results/` directory (which is `.gitignore`d). On a fresh clone or CI runner, **6 of 8 tests in `tests-api.test.js` fail immediately**.
2. **Zero Coverage on High-Risk Modules:** No tests exist for `appConfigService.js` / `/api/apps` (CRUD, SSRF, `test-connection`), `testExecutionService.startManagedRun()` / `stopManagedRun()` / 409 lock / JTL write, `testController.serveHtmlReport()`, or any React component.
3. **Missing PR CI Workflow:** `.github/workflows/performance-gate.yml` is the sole workflow and runs only on a nightly cron or manual dispatch; it does **not** run unit tests, analysis tests, JMeter framework tests, or `frontend` Vite builds on PRs/pushes.
4. **No Committed Baselines:** `performance/baselines/` does not exist in the repository yet, so `ci-gate.js` skips regression checks by default.

---

## 6. Module Evolution Matrix (Enhance vs. Consolidate vs. Introduce)

To respect the architectural guardrails (no second application, no separate orchestrator, no rewriting working code), modules are categorized strictly:

| Action | Module(s) | Rationale |
|---|---|---|
| **Preserve Intact** | `claim*`, `payment*`, `report*`, `db/seed.js`, `bottleneckService.js`, `cacheService.js`, `monitoring/tracer.js`, `monitoring/dogstatsd.js`, `jmeter/test-plans/*.jmx`, `analysis/analyzer.js`, `analysis/narrative.js`, `analysis/ci-gate.js`, `analysis/repair-agent.js` | Working, well-tested core Billing SUT, bottleneck lab, JMeter plans, observability, and deterministic analysis engines. |
| **Consolidate / Retire** | `backend/src/routes/testRunRoutes.js`, `controllers/testRunController.js`, `services/testRunService.js` | Unmounted dead duplicates of `testRoutes`/`testController`/`testExecutionService`. Port the quote-aware CSV parser and adaptive bucketing into one shared JTL utility, then remove the dead duplicates. |
| **Enhance Existing** | `backend/src/services/appConfigService.js`, `backend/src/services/testExecutionService.js`, `backend/src/controllers/testController.js`, `backend/src/middleware/adminAuth.js`, `backend/src/middleware/metrics.js`, `analysis/reportGenerator.js`, `jmeter/scripts/run-test.sh`, `jmeter/scripts/validate-jtl.js`, `jmeter/Dockerfile`, `frontend/src/components/*` | Add SSRF/allowlist guard & secret protection; replace in-process `fetch()` loop with real JMeter execution adapter + queue; persist state to Postgres; fix polling storm, telemetry snapshots, `bucket` key, and live chart bugs. |
| **Genuinely New Modules** | 1. `backend/src/security/targetPolicy.js` (SSRF & target authorization validator)<br>2. `backend/src/services/jmeterProcessAdapter.js` (JMeter process/container lifecycle manager)<br>3. `backend/src/services/jtlParserService.js` (streaming, quote-aware shared JTL parser)<br>4. `backend/src/services/telemetryCaptureService.js` (run-scoped app/DB/cgroup telemetry sampler)<br>5. `backend/src/db/migrations/` + `repositories/` (SQL migrations & persistence for platform tables)<br>6. `backend/src/services/baselineService.js` (persisted SLA profiles & baselines)<br>7. `.github/workflows/ci.yml` (PR unit/analysis/build verification) | Each fills a genuine architectural capability gap with zero overlap with existing modules. |
