# PEDP Phased Implementation Roadmap

**Repository:** `SandeepDwivedi0206/pedp`  
**Version:** 1.0 (Phase 0 Roadmap)  
**Date:** December 17, 2026

---

## 1. Phasing Strategy & Dependency Graph

Implementation is sequenced to eliminate **active security and correctness defects first** (Phase 1), establish **durable PostgreSQL persistence** (Phase 2), unify **real Apache JMeter execution** (Phase 3), harden **observability and streaming JTL telemetry** (Phase 4), deliver **governed SLAs, baselines, and UI parity** (Phase 5), and lock in **CI/CD quality gates and operational hygiene** (Phase 6).

```mermaid
flowchart LR
    P1["Phase 1<br/>Security, SSRF &<br/>Critical Correctness"] --> P2["Phase 2<br/>PostgreSQL Persistence<br/>& Migrations"]
    P2 --> P3["Phase 3<br/>Real JMeter Execution,<br/>Queue & Recovery"]
    P2 --> P4["Phase 4<br/>Streaming JTL &<br/>Run-Scoped Telemetry"]
    P3 --> P4
    P4 --> P5["Phase 5<br/>SLA Profiles, Baselines,<br/>Report Cache & UI Parity"]
    P1 --> P6["Phase 6<br/>PR CI Pipeline,<br/>Test Hardening & Retention"]
    P5 --> P6
```

---

## 2. Detailed Implementation Phases

### Phase 1 — Security Hardening, SSRF Prevention & Critical Correctness Fixes
**Objective:** Close all CRITICAL/HIGH security vulnerabilities, stop the dashboard analysis/LLM polling storm, fix clean-checkout unit test failures, and retire dead duplicate modules.  
**Dependencies:** None (immediate start).

**Files Affected:**
- **New:** `backend/src/security/targetPolicy.js`
- **Enhance:** `backend/src/services/appConfigService.js`, `backend/src/routes/appConfigRoutes.js`, `backend/src/middleware/adminAuth.js`, `backend/src/config/env.js`, `backend/src/app.js`, `backend/src/controllers/testController.js`, `backend/src/services/testExecutionService.js`, `analysis/analyzer.js`, `jmeter/scripts/run-test.sh`, `frontend/src/components/BottleneckAnalysisSection.jsx`, `frontend/src/components/Navbar.jsx`, `backend/tests/unit/tests-api.test.js`
- **Retire:** `backend/src/routes/testRunRoutes.js`, `backend/src/controllers/testRunController.js`, `backend/src/services/testRunService.js`

**Key Tasks:**
1. Implement `targetPolicy.js`: deny-by-default hostname allowlist (`PEDP_ALLOWED_TARGET_HOSTS`), DNS resolution + IP-range blocking (link-local, cloud metadata, unspecified, multicast, internal Docker infra services), and `redirect: 'error'` on `testAppConnection`.
2. Mask `headers` in `appConfigService.listApps()` / `GET /api/apps`; never return raw `Authorization` values in API responses; require admin token for viewing/editing sensitive app config.
3. Guard `"Use Local Dev Token"` button in `Navbar.jsx` behind `import.meta.env.DEV`; fail fast in `config/env.js` if `NODE_ENV=production` with default `ADMIN_API_TOKEN`; enable `trust proxy`.
4. Remove `metrics?.timestamp` from `BottleneckAnalysisSection.jsx` `useEffect` dependencies so `/analysis` is fetched only on run/threshold change.
5. Stop attaching live `buildCurrentInfraSnapshot()` to completed historical runs in `testController.js` (only attach when `run.status === 'running'` or explicit `?includeLiveInfra=true`).
6. Fix `bucket` field fallback in `analysis/analyzer.js` (`point.bucket ?? (point.offsetSec !== undefined ? \`+${point.offsetSec}s\` : point.timestamp)`) and CSV-escape `label` in `testExecutionService.js` JTL writer.
7. Move `DD_API_KEY` out of JMeter CLI argv into an ephemeral `0600` `-q` properties file in `run-test.sh`.
8. Make `backend/tests/unit/tests-api.test.js` self-contained using temp JTL/metadata fixtures (zero dependence on gitignored `jmeter/results/`), add unit tests for `targetPolicy.js` and `/api/apps`, and remove unmounted `testRun*` dead files.

**Acceptance Criteria:**
- Attempts to register or test-connect `http://169.254.169.254`, `http://127.0.0.1:5432`, `http://postgres:5432`, `http://example.com` (not allowlisted), or a 302 redirect to loopback are rejected with HTTP 400/403.
- `GET /api/apps` never exposes raw `Authorization` header values.
- Dashboard polling at 1.5s produces **zero** repeated calls to `GET /api/tests/runs/:runId/analysis`.
- Saturation knee and latency spike findings display concrete time offsets (never `"bucket N/A"`).
- `npm --prefix backend test` passes 100% on a clean clone with an empty `jmeter/results/` directory.

---

### Phase 2 — PostgreSQL Persistence Layer & Unified Platform Registry
**Objective:** Persist applications, environments, test runs, SLA profiles, baselines, and audit logs in PostgreSQL while preserving the Billing tables (`claims`, `payments`) untouched.  
**Dependencies:** Phase 1.

**Files Affected:**
- **New:** `backend/src/db/migrate.js`, `database/migrations/001_perf_platform_tables.sql`, `backend/src/repositories/appRepository.js`, `backend/src/repositories/runRepository.js`, `backend/src/repositories/auditRepository.js`
- **Enhance:** `backend/src/server.js`, `backend/src/services/appConfigService.js`, `backend/src/services/testExecutionService.js`, `backend/src/middleware/adminAuth.js`, `docker-compose.yml`

**Key Tasks:**
1. Add idempotent SQL migration runner (`migrate.js`) executed on backend startup (and CLI `npm run migrate`) creating `perf_schema_migrations`, `perf_applications`, `perf_environments`, `perf_test_runs`, `perf_run_telemetry_snapshots`, `perf_sla_profiles`, `perf_baselines`, `perf_report_cache`, and `perf_audit_events`.
2. Migrate `appConfigService.js` from `reports/app-targets.json` to `perf_applications` + `perf_environments` with explicit `authorized`, `max_users`, `max_duration_sec`, `max_rps`, and encrypted/env-ref credentials; support one-time import if legacy `app-targets.json` exists.
3. Persist all run lifecycle transitions into `perf_test_runs`, plus startup reconciliation indexing any CLI-created runs from `jmeter/results/`.
4. Persist `recordAuditEvent()` entries to `perf_audit_events` with pagination and filtering on `GET /api/tests/audit`.

**Acceptance Criteria:**
- Restarting `pedp-backend` preserves all registered applications, environments, run history, and audit trail entries.
- `GET /api/tests/runs` queries indexed PostgreSQL rows (sub-20ms response, zero synchronous filesystem directory scanning).
- `claims` and `payments` tables, indexes, and Billing API integration tests remain 100% intact and passing.

---

### Phase 3 — Real Apache JMeter Execution, Concurrency Queue, Recovery & Cleanup
**Objective:** Unify dashboard and CLI execution under Apache JMeter 5.6.3 with isolated process management, FIFO queueing, clean cancellation, crash recovery, and non-root container alignment.  
**Dependencies:** Phase 2.

**Files Affected:**
- **New:** `backend/src/services/jmeterProcessAdapter.js`, `jmeter/scripts/build-custom-plan.js`
- **Enhance:** `backend/src/services/testExecutionService.js`, `backend/src/server.js`, `jmeter/Dockerfile`, `jmeter/scripts/run-test.sh`, `jmeter/scripts/validate-jtl.js`, `docker-compose.yml`

**Key Tasks:**
1. Update `jmeter/Dockerfile` to run as non-root UID 1000 (`node`/matching UID) so `jmeter` and `backend` share `./jmeter/results` and `./reports` cleanly without `0o777`/`0o666` workarounds.
2. Enhance `run-test.sh` and `validate-jtl.js` to enforce strict pre-run target health check (fail-fast option), persist full `config` (`users`, `rampUp`, `duration`, `thinkTimeMs`, stage/spike/safety params), `appId`, `envId`, `executor`, and active bottleneck snapshot into `run-metadata.json`.
3. Build `jmeter/scripts/build-custom-plan.js` to deterministically synthesize valid JMeter 5.6.3 JMX plans for authorized custom applications (`perf_environments.endpoints_json`).
4. Implement `jmeterProcessAdapter.js` (`local-binary` and `docker-worker` modes, zero shell interpolation, `-q` temp secret properties file, PID/container ID tracking, live summariser progress parsing, graceful stop escalating to `SIGKILL`).
5. Replace the in-process `fetch()` loop in `testExecutionService.js` with DB-backed FIFO queueing, advisory-lock concurrency enforcement (`PEDP_MAX_CONCURRENT_RUNS`), 5s heartbeats, startup stale-run/orphan reconciliation, and `server.js` graceful shutdown cancellation.

**Acceptance Criteria:**
- Starting any scenario (`smoke`, `load`, `stress`, `spike`, `endurance`, `billing-workflow`) from the React dashboard executes real Apache JMeter 5.6.3, honors stress stages & safety guard, and produces both `results.jtl` and a browsable JMeter `html-report/index.html`.
- Running a load test against `sample-billing` adds zero load-generator CPU/event-loop overhead to `pedp-backend`.
- Clicking **Stop Run** terminates JMeter within 15 seconds, cleans temporary files, marks the run `cancelled`, and starts the next queued run.
- Killing `pedp-backend` mid-run and restarting automatically marks the interrupted run as `interrupted` and cleans up any orphaned JMeter process/container.

---

### Phase 4 — Streaming JTL Parsing & Run-Scoped Observability
**Objective:** Replace blocking JTL reads with constant-memory streaming, capture authentic run-scoped infrastructure/DB telemetry, and fix container resource accuracy and live dashboard charts.  
**Dependencies:** Phase 2, Phase 3.

**Files Affected:**
- **New:** `backend/src/services/jtlParserService.js`, `backend/src/services/telemetryCaptureService.js`
- **Enhance:** `backend/src/middleware/metrics.js`, `backend/src/db/pool.js`, `backend/src/services/testExecutionService.js`, `backend/src/controllers/testController.js`, `analysis/reportGenerator.js`, `frontend/src/components/PerformanceTrendsSection.jsx`

**Key Tasks:**
1. Implement `jtlParserService.js` using `readline` + `fs.createReadStream`, quote-aware CSV parsing, adaptive bucket intervals, and canonical time-series output (`bucket`, `offsetSec`, `timestamp`, `throughputRps`, `avgResponseTimeMs`, `p95ResponseTimeMs`, `p99ResponseTimeMs`, `errorRatePct`, `activeThreads`).
2. Wire `jtlParserService.js` into both `testExecutionService.js` and `analysis/reportGenerator.js` CLI so CLI auto-reports evaluate full time-series trends, saturation knees, and MAD spikes.
3. Implement `telemetryCaptureService.js` to sample app/cgroup/PostgreSQL (`pg_stat_activity`, `pg_stat_database` cache hit ratio, pool metrics) every 5s during active runs into `perf_run_telemetry_snapshots`, and feed persisted run-scoped telemetry into `analyzePerformance()` and `reportGenerator.js`.
4. Enhance `middleware/metrics.js` with Linux cgroup v2/v1 container CPU/memory limit awareness and Node.js event-loop delay (`monitorEventLoopDelay`).
5. Fix `PerformanceTrendsSection.jsx` live backend mode to plot interval `throughputRps` and `errorRatePercent` rather than cumulative counts.

**Acceptance Criteria:**
- Parsing a 100,000-row JTL file completes asynchronously without blocking `/health` responses (>50ms) and stays under bounded memory.
- Historical run analysis and reports always render the exact infra/DB telemetry captured during that run (invariant even if bottleneck simulations are toggled later).
- Docker container memory % in `/api/metrics` reflects the container's 512 MB cgroup limit, not host RAM.
- CLI-generated executive reports include saturation knee and latency spike analysis matching API-generated reports.

---

### Phase 5 — Governed SLA Profiles, Baselines, Report Caching & Frontend Parity
**Objective:** Unify threshold defaults, deliver API/UI baseline & SLA profile governance, make report GETs idempotent/cached, and surface all analysis insights in the React dashboard.  
**Dependencies:** Phase 4.

**Files Affected:**
- **New:** `backend/src/services/baselineService.js`
- **Enhance:** `backend/src/controllers/testController.js`, `backend/src/routes/testRoutes.js`, `backend/src/config/env.js`, `analysis/reportGenerator.js`, `analysis/ci-gate.js`, `frontend/src/api/client.js`, `frontend/src/components/BottleneckAnalysisSection.jsx`, `frontend/src/components/TestRunnerPanel.jsx`, `frontend/src/components/TestHistorySection.jsx`, `frontend/src/components/AppConfigPanel.jsx`

**Key Tasks:**
1. Consolidate threshold defaults into `analysis/analyzer.js` and expose `GET /api/tests/defaults`; remove conflicting defaults from `env.js` and React state.
2. Implement `baselineService.js` and REST endpoints for SLA profiles (`GET/POST/PUT /api/tests/sla-profiles`) and baseline promotion (`GET/POST /api/tests/baselines`, enforcing `PASS`-only promotion) with `ci-gate.js` integration.
3. Cache analysis + advisory LLM narratives in `perf_report_cache`; eliminate duplicate `analyzePerformance()` call in `reportGenerator.js`; make `GET /report` pure/read-only (no unauthenticated disk writes) and add `POST /api/tests/runs/:runId/reports` for explicit artifact generation; render dynamic `applicationName` and `environment` in Section 2.
4. Upgrade React UI:
   - `BottleneckAnalysisSection.jsx`: render executive narrative (with rule-based vs LLM badge and citation metadata), requirement compliance table, baseline regression summary, and saturation knee card.
   - `TestRunnerPanel.jsx`: environment selector, hide Billing workload weights when a custom app is selected, expose stress/spike/safety-guard parameters, show queued run status.
   - `TestHistorySection.jsx`: add "Promote as Active Baseline" button for `PASS` runs.
   - `AppConfigPanel.jsx`: environment configuration with authorization status badge and execution limits (`maxUsers`, `maxDuration`, `maxRps`).

**Acceptance Criteria:**
- Identical run produces identical verdicts across API, React UI, and `ci-gate.js`.
- Promoting a `PASS` run as baseline via UI/API immediately enables regression comparison on subsequent runs of the same `(app, env, scenario)`.
- Viewing `/api/tests/runs/:runId/report` never writes to disk on GET and serves cached narrative without re-invoking the LLM.
- Custom app executive reports accurately display the custom application name, environment, and target URL.

---

### Phase 6 — CI/CD Quality Gates, Comprehensive Test Coverage & Operational Retention
**Objective:** Establish automated PR verification, close test blind spots, add artifact retention and synthetic DB reset controls, and commit initial performance baselines.  
**Dependencies:** Phase 1 (can start early), completed after Phase 5.

**Files Affected:**
- **New:** `.github/workflows/ci.yml`, `backend/tests/unit/target-policy.test.js`, `backend/tests/unit/app-config.test.js`, `backend/tests/unit/jtl-parser.test.js`, `backend/src/services/retentionService.js`, `performance/baselines/load.json` (generated from verified CI PASS run)
- **Enhance:** `.github/workflows/performance-gate.yml`, `backend/package.json`, `frontend/package.json`, `backend/src/routes/bottleneckRoutes.js`

**Key Tasks:**
1. Create `.github/workflows/ci.yml` triggered on `push` and `pull_request`: runs `npm --prefix backend test`, `node --test jmeter/scripts/test-jmeter-framework.js`, `node analysis/test-analysis.js`, `node analysis/test-ci-gate.js`, `node analysis/test-narrative.js`, `node analysis/test-repair-agent.js`, and `npm --prefix frontend run build` (+ Vitest unit tests).
2. Add comprehensive unit & integration tests covering SSRF/target policy, PostgreSQL migrations & repositories, JMeter adapter mock lifecycle (queue, cancel, stale recovery), streaming JTL parser, and React dashboard smoke rendering.
3. Implement `retentionService.js` (scheduled cleanup of expired artifact directories beyond `PEDP_ARTIFACT_RETENTION_DAYS` / `PEDP_MAX_STORED_RUNS`, excluding active baselines) and an admin-protected synthetic dataset reset endpoint (`POST /api/admin/dataset/reset`) invoking `seed.js --force` so sequential benchmark runs always start from identical 10k/5k row cardinalities.
4. Set `NODE_ENV=test` consistently in `backend/package.json` `test` script to silence `morgan` noise and guarantee deterministic rate-limiter behavior.

**Acceptance Criteria:**
- Every PR automatically runs all backend, JMeter framework, analysis, narrative, CI gate, repair-agent, and frontend build checks and fails on any regression.
- Artifact pruning deletes expired non-baseline runs while preserving promoted baseline artifacts indefinitely.
- Synthetic Billing dataset can be reset deterministically to 10,000 claims / 5,000 payments between benchmark series.

---

## 3. Risk Register & Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Docker socket mounting (`docker-worker` mode) increases host attack surface | Medium | High | Prefer `local-binary` JMeter inside a dedicated non-root runner container or narrow socket proxy (read-only/container-create scoped); never expose Docker socket directly to public networks. |
| PostgreSQL migration failure on existing developer volumes | Low | Medium | Keep migrations strictly additive (`CREATE TABLE IF NOT EXISTS perf_*`), never alter `claims`/`payments`, wrap each migration in a transaction. |
| Breaking existing CLI workflow (`run-test.ps1` / `performance-gate.yml`) | Medium | High | Maintain full backward compatibility for `run-test.sh` CLI flags, `run-metadata.json` schema fields, and `ci-gate.js` exit codes (`0`/`1`/`2`). |
| Large endurance JTL files overwhelming disk or memory | Medium | Medium | Constant-memory `readline` streaming in `jtlParserService.js`, adaptive bucket granularity, and automated artifact retention pruning. |

---

## 4. Prioritized First Five Implementation Changes

| Priority | Change | Exact Existing Files Affected | Reason |
|---|---|---|---|
| **1** | **Enforce SSRF Prevention, Target Allowlist & Secret Masking** | `backend/src/services/appConfigService.js`, `backend/src/routes/appConfigRoutes.js`, `backend/src/config/env.js` *(+ new `backend/src/security/targetPolicy.js`)* | Closes CRITICAL SSRF, arbitrary-target DoS load generation, and unauthenticated plaintext `Authorization` header disclosure. |
| **2** | **Eliminate Dashboard Analysis & LLM Polling Storm + Fix Historical Telemetry Contamination** | `frontend/src/components/BottleneckAnalysisSection.jsx`, `backend/src/controllers/testController.js` | Stops `metrics?.timestamp` from triggering synchronous JTL disk reads and external LLM API calls every 1.5s–3s per browser tab, and prevents live runtime metrics from corrupting historical run verdicts/reports. |
| **3** | **Make Unit Tests Clean-Checkout Safe & Retire Unmounted Dead Duplicate Modules** | `backend/tests/unit/tests-api.test.js`, `backend/src/routes/testRunRoutes.js`, `backend/src/controllers/testRunController.js`, `backend/src/services/testRunService.js` | Fixes 6/8 unit tests that fail on any fresh clone without local gitignored `jmeter/results/` artifacts, and removes ~600 LOC of unmounted duplicate code before adding new capabilities. |
| **4** | **Fix JTL Time-Series Schema (`bucket`) & CSV Escaping Bugs + Harden Dev Admin Token** | `analysis/analyzer.js`, `backend/src/services/testExecutionService.js`, `frontend/src/components/Navbar.jsx`, `backend/src/app.js` | Fixes `"bucket N/A"` in saturation knee/latency spike findings, prevents comma-containing endpoint labels from corrupting JTL files, gates the hardcoded dev token button to `DEV`, and enables `trust proxy` for accurate rate-limiting/audit IPs behind Nginx. |
| **5** | **Introduce PostgreSQL Platform Schema Migrations & Run/App/Audit Persistence** | `backend/src/server.js`, `backend/src/middleware/adminAuth.js`, `backend/src/services/appConfigService.js`, `backend/src/services/testExecutionService.js` *(+ new `backend/src/db/migrate.js` & `database/migrations/001_perf_platform_tables.sql`)* | Establishes durable relational persistence for target apps, environments, runs, and audit logs — the prerequisite foundation for Phase 3 real JMeter execution, FIFO queueing, crash recovery, and Phase 4 run-scoped telemetry. |
