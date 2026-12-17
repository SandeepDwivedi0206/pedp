# PEDP – P2: Execution Integrity & Performance Measurement Correctness

**Branch:** `feature/pedp-jmeter-execution-integrity`  
**Phase:** P2 (Execution Integrity and Performance Measurement Correctness)  
**Prerequisite:** P1 (Security & Target Authorization Hardening)

---

## 1. Before / After Execution Architecture

### Before P2 (Split-Brain Execution)
```
CLI Path:
  Operator -> jmeter/scripts/run-test.sh -> Apache JMeter 5.6.3 -> results.jtl + html-report -> validate-jtl.js

Dashboard Path (REMOVED):
  Dashboard -> POST /api/tests/runs -> testExecutionService.js
            -> In-process Node.js fetch() worker loop inside Express backend!
            -> Synthetic hand-rolled JTL lines (no HTML dashboard, distorted backend CPU/heap telemetry,
               bypassed JMX thread groups, stepped stress stages, spike bursts, and Safety Threshold Guard)
```

### After P2 (Single Authoritative JMeter Execution Path)
```
Dashboard / API / CI
   │
   ▼
POST /api/tests/runs (requireAdminToken + mgmtLimiter)
   │
   ▼
Execution Manager (backend/src/services/testExecutionService.js)
   ├── Validates scenario, VU/duration bounds, Safety Threshold Guard params
   ├── Enforces P1 target authorization (validateTargetUrl)
   ├── Enforces singleton active-run lock (409 RunAlreadyActive)
   ├── Enforces explicit Run State Machine (runStateMachine.js)
   └── Samples run-scoped backend telemetry during active execution window
   │
   ▼
JMeter Process Adapter (backend/src/execution/jmeterAdapter.js)
   ├── Re-validates target + DNS resolution (resolveAndAuthorizeTarget)
   ├── Builds scenario-specific JMeter properties for all 6 scenarios
   ├── Writes ephemeral 0600 run.properties & secrets.properties (zero secrets in argv)
   └── Spawns Apache JMeter with shell: false and isolated run directory
   │
   ▼
Apache JMeter 5.6.3 (Non-GUI)
   ├── Produces results.jtl, html-report/index.html, html-report/statistics.json, jmeter.log
   └── Cleanup hook removes all ephemeral .pedp-* files on exit/error/cancellation
   │
   ▼
Authoritative JTL Parser & Normalizer (analysis/jtlNormalizer.js)
   ├── RFC-4180 quoted CSV parser + required column validation + run ownership validation
   ├── Preserves missing metrics as null (never coerces missing metrics to 0)
   ├── Distinguishes 0 measured requests from unavailable/corrupt JTL
   └── Produces canonical time-series buckets (`bucket`, `timestamp`, `offsetSec`, ...)
   │
   ▼
Automated Analyzer & Executive Reporter (analysis/analyzer.js, analysis/reportGenerator.js)
   └── Consumes run-scoped telemetry only (never contaminates historical runs with live metrics)
```

---

## 2. Execution Lifecycle & State Transitions

Implemented in `backend/src/execution/runStateMachine.js`.

| State | Category | Allowed Next States | Meaning |
| --- | --- | --- | --- |
| `QUEUED` | Active | `STARTING`, `STOPPING`, `CANCELLED`, `FAILED` | Run accepted (`202 Accepted`), lock acquired, awaiting process setup. |
| `STARTING` | Active | `RUNNING`, `STOPPING`, `FAILED`, `CANCELLED` | Re-validating target policy, preparing ephemeral property files, spawning JMeter. |
| `RUNNING` | Active | `STOPPING`, `COMPLETED`, `FAILED`, `CANCELLED` | JMeter child process actively generating load and writing `results.jtl`. |
| `STOPPING` | Active | `CANCELLED`, `FAILED`, `COMPLETED` | Operator cancellation requested; `SIGTERM` sent (escalates to `SIGKILL`). |
| `COMPLETED` | Terminal | *(none)* | **Strict rule:** requires `exitCode === 0` **and** valid normalized `results.jtl`. |
| `FAILED` | Terminal | *(none)* | Spawn error, non-zero exit code, or missing/malformed JTL artifact. Retains diagnostic metadata. |
| `CANCELLED` | Terminal | *(none)* | Stopped by operator; retains partial JTL diagnostics (`dataQuality.partial = true`). |

Invalid transitions (such as `QUEUED -> COMPLETED`, `COMPLETED -> RUNNING`, `FAILED -> COMPLETED`, or `CANCELLED -> RUNNING`) throw `AppError(409, 'InvalidRunStateTransition')`. Every transition is recorded in `run.stateHistory` with ISO timestamps and reasons.

---

## 3. Files Modified & Added

### Added
- `analysis/jtlNormalizer.js` — Shared RFC-4180 JTL parser, required-column validator, ownership validator, null-preserving metric normalizer, and canonical time-series bucket builder.
- `backend/src/execution/runStateMachine.js` — Canonical 7-state lifecycle machine with strict transition enforcement.
- `backend/src/execution/jmeterAdapter.js` — Safe `shell: false` Apache JMeter process adapter supporting all 6 scenarios, Safety Threshold Guard, custom authorized targets, `0600` ephemeral secrets files, and process-group cancellation.
- `backend/tests/unit/jmeter-execution-integrity.test.js` — Deterministic unit tests with mocked child processes for execution, concurrency, state transitions, exit codes, JTL failures, cancellation, cleanup, and P1 target enforcement.
- `backend/tests/unit/jtl-and-telemetry-integrity.test.js` — Unit/API tests for quoted CSV parsing, null preservation, zero-vs-missing distinction, JTL ownership, time-series `bucket` consistency, historical telemetry isolation, and frontend polling/interval contracts.
- `backend/tests/integration/jmeter-real-execution.test.js` — Real Apache JMeter 5.6.3 end-to-end integration test verifying JTL + HTML dashboard generation, secret forwarding, and temp file cleanup.
- `docs/architecture/PEDP_P2_EXECUTION_INTEGRITY.md` — This document.

### Modified
- `backend/src/services/testExecutionService.js` — Removed in-process Node.js fetch loop completely; unified execution through `jmeterAdapter.js`, `runStateMachine.js`, `jtlNormalizer.js`, and run-scoped telemetry sampling.
- `backend/src/controllers/testController.js` — Enforced historical telemetry isolation (`resolveRunInfraSnapshot`) across `analyzeRun` and `exportRunReport`.
- `backend/src/config/env.js` & `.env.example` — Added JMeter binary, test-plan/data/script directories, execution mode, and force-kill timeout settings.
- `analysis/analyzer.js` — Resolved the `point.bucket` mismatch (`resolveBucketLabel`) and guarded `null` metric comparisons cleanly.
- `analysis/reportGenerator.js` — Preserved `null` KPIs (rendered as `N/A`), added explicit `sections.artifacts`, and unified CLI mode to parse `results.jtl` through `analysis/jtlNormalizer.js`.
- `analysis/ci-gate.js` — Case-insensitive check for canonical `COMPLETED` run status.
- `jmeter/scripts/validate-jtl.js` — Integrated `analysis/jtlNormalizer.js` and strict `COMPLETED`/`FAILED` gating.
- `jmeter/scripts/run-test.sh` — Added validated `RUN_ID` override and optional `CUSTOM_SECRET_PROPS_FILE` (`-q`) forwarding.
- `jmeter/Dockerfile` — Hardened container to drop root privileges (`USER node`, UID 1000 matching backend container).
- `frontend/src/components/BottleneckAnalysisSection.jsx` & `frontend/src/App.jsx` — Removed `metrics?.timestamp` from `useEffect` dependencies, added completed-run analysis cache (`analysisCacheRef`), and added explicit `Refresh Analysis` trigger.
- `frontend/src/components/PerformanceTrendsSection.jsx` — Switched live backend trend charts from cumulative counts to actual interval rates (`throughputRps`, `errorRatePercent`).
- `frontend/src/components/ExecutiveOverview.jsx`, `frontend/src/components/TestHistorySection.jsx`, `frontend/src/components/TestRunnerPanel.jsx` — Updated status badges, `null` KPI formatting, and JMeter runner bounds (1–200 VUs, 5–1800s).

---

## 4. JMeter Process Management Design

1. **Zero Shell Execution:** `child_process.spawn(command, args, { shell: false, env: controlledEnv })` is used unconditionally. Untrusted input is never interpolated into shell strings.
2. **Windows Direct JVM Launch:** On Windows, when `ApacheJMeter.jar` is present alongside `jmeter.bat` or in `JMETER_HOME`, the adapter spawns `java.exe -jar ApacheJMeter.jar ...` directly with `shell: false`, avoiding Node.js 22 `.bat` `EINVAL` errors and ensuring `child.pid` points to the actual JMeter JVM process.
3. **Scenario Property Mapping:**
   - `smoke`, `load`, `endurance`, `billing-workflow`: forwards `USERS`, `RAMP_UP`, `DURATION`, `THINK_TIME_MS`, and workload `WEIGHT_*` properties.
   - `stress`: distributes configured VUs across `STAGE1_USERS`..`STAGE4_USERS`, stepped delays/durations (`STAGE1_DURATION`..`STAGE4_DURATION`, `STAGE2_DELAY`..`STAGE4_DELAY`), and forwards Safety Threshold Guard overrides (`MAX_ERROR_RATE_PCT`, `MAX_AVG_LATENCY_MS`, `SAFETY_MIN_SAMPLES`).
   - `spike`: maps `BASE_USERS`, `BASE_RAMP_UP`, `SPIKE_USERS`, `SPIKE_RAMP_UP`, `SPIKE_DELAY`, `SPIKE_DURATION`.
   - Authorized custom apps (`!targetApp.builtIn`): generates an XML-escaped ephemeral JMeter 5.6.3 `.jmx` with `HTTPSampler.follow_redirects=false` and `HTTPSampler.auto_redirects=false`, referencing sensitive headers only via `${__P(PEDP_CUSTOM_HEADER_N,)}`.
4. **Cancellation & Stale Lock Recovery:**
   - On POSIX, spawns with `detached: true` so JMeter gets its own process group (`PGID == child.pid`).
   - `stopManagedRun()` transitions the run to `STOPPING`, sends `SIGTERM` to `-child.pid` (process group, falling back to `child.kill`), and starts an unref'd `SIGKILL` escalation timer (`JMETER_FORCE_KILL_MS`, default 5000ms).
   - `finally` unconditionally clears `activeRunId` and deletes all ephemeral `.pedp-*` files, preventing stale locks from permanently blocking future runs.

---

## 5. JTL Normalization Contract (`analysis/jtlNormalizer.js`)

- **Required Columns:** `timeStamp`, `elapsed`, `label`, `success`. Missing any required column yields `{ valid: false, summary: null }`.
- **CSV Parsing:** RFC-4180 compliant (`parseCsvLine`) handling quoted fields with commas, doubled quotes (`""`), and unclosed-quote detection for truncated tail rows.
- **Null vs. Zero Semantics:**
  - Missing/corrupt JTL → `valid: false`, `summary: null`.
  - Valid header with 0 HTTP samples → `valid: true`, `summary.totalRequests: 0`, latency/throughput/error-rate fields are `null`, `dataQuality.zeroRequests: true`.
  - Missing optional columns (`bytes`, `sentBytes`, `allThreads`) → `receivedKBPerSec`, `sentKBPerSec`, `peakConcurrentUsers` remain `null` (never coerced to `0`).
- **Units:** Explicitly preserved in `summary.units`: `{ latency: 'ms', throughput: 'req/s', errorRate: '%', dataRate: 'KB/s', duration: 's' }`.
- **Canonical Time-Series Point Contract:**
  ```json
  {
    "bucket": "2026-12-17T10:00:00.000Z",
    "timestamp": "2026-12-17T10:00:00.000Z",
    "bucketMs": 2000,
    "offsetSec": 0,
    "requests": 12,
    "errors": 0,
    "throughputRps": 6,
    "avgResponseTimeMs": 24.5,
    "p95ResponseTimeMs": 42,
    "errorRatePct": 0,
    "activeThreads": 5
  }
  ```

---

## 6. Artifact Lifecycle

Each execution receives an isolated directory `<JMETER_RESULTS_DIR>/<runId>/`:
1. **Before launch:** Directory created; ephemeral `.pedp-run-<runId>.properties`, optional `.pedp-secrets-<runId>.properties` (`0600`), and optional ephemeral `.pedp-*-plan-<runId>.jmx` (`0600`) written. Initial `run-metadata.json` written atomically (`tmp` + `rename`).
2. **During execution:** JMeter streams samples into `results.jtl` and logs into `jmeter.log`. Execution Manager periodically samples run-scoped backend telemetry and reads safe live JTL progress.
3. **On exit / cancellation / error:**
   - All `.pedp-*` ephemeral temp files are unconditionally deleted in `finally`.
   - `results.jtl` is validated for ownership (`validateJtlOwnership`) and parsed via `parseJtlFile`.
   - `html-report/index.html` and `html-report/statistics.json` presence is verified and recorded in `run.artifacts`.
   - Final normalized `run-metadata.json` is written atomically.

---

## 7. Security Controls Preserved (P1 Continuity)

- Synchronous `validateTargetUrl()` on `POST /api/tests/runs` rejects unauthorized targets with `403` before accepting the run.
- Asynchronous `resolveAndAuthorizeTarget()` immediately before spawning JMeter re-verifies DNS records and private-network allowlists (`PEDP_ALLOWED_TARGET_HOSTS`, `PEDP_ALLOWED_PRIVATE_CIDRS`, `PEDP_ALLOW_PRIVATE_TARGETS`) while hard-blocking cloud metadata/link-local addresses.
- Custom target JMX samplers enforce `follow_redirects=false` and `auto_redirects=false`.
- `DD_API_KEY` and custom target `Authorization` headers are **never** passed in process CLI `argv` or written into JMX XML or `run-metadata.json`; they exist only in `0600` ephemeral `.properties` files deleted immediately on exit.
- `stdout`/`stderr` tails and error strings are redacted via `redactSensitiveText()`.
- `jmeter/Dockerfile` now runs as non-root `USER node` (UID 1000).

---

## 8. Test Results

All suites verified on a clean isolated `os.tmpdir()` checkout state (zero reliance on gitignored local `jmeter/results/`):

| Test Suite | Command | Result |
| --- | --- | --- |
| Backend Unit, P1 Security & P2 Execution Integrity | `npm --prefix backend test` | **64 / 64 passed** |
| Real Apache JMeter 5.6.3 End-to-End Integration | `node --test backend/tests/integration/jmeter-real-execution.test.js` | **1 / 1 passed** |
| JMeter Framework Validation | `node --test jmeter/scripts/test-jmeter-framework.js` | **4 / 4 passed** |
| Analysis, CI Gate, Executive Narrative & Repair Agent | `node analysis/test-*.js` | **47 / 47 passed** |

---

## 9. Known Limitations

1. **In-Memory Active Run Registry (P3 Scope):** Active run tracking (`managedRuns`, `activeRunId`) remains in-memory in P2. If the backend Node.js process crashes mid-run, restart recovery and durable PostgreSQL platform-state persistence will be delivered in **P3**.
2. **Containerized Backend Invoking JMeter:** In `docker-compose.yml`, the `backend` image (`node:22-alpine`) does not bundle a JDK/JMeter binary by default (`jmeter` is a separate profile container). Local host runs with JMeter installed execute directly out of the box; full sidecar/worker dispatch from containerized backend to isolated JMeter runner containers is deferred to **P3/P4** (intentionally avoiding mounting `/var/run/docker.sock` into the backend container, which would weaken container isolation).
3. **DNS Pinning Inside External JMeter JVM:** `jmeterAdapter.js` validates all DNS A/AAAA records via `resolveAndAuthorizeTarget()` immediately prior to spawning JMeter and disables HTTP redirects inside custom JMX samplers. However, Apache JMeter's `HttpClient4` performs its own JVM DNS lookup during load generation; full network-egress enforcement for untrusted DNS TTL=0 targets requires container/VPC egress rules in deployment environments.

---

## 10. Remaining Technical Debt (Queued for P3+)

- **P3 (Platform Persistence & Recovery):** Persist `runs`, `applications` (encrypted credentials), `audit_events`, and `artifacts` in PostgreSQL with restart reconciliation for orphaned `RUNNING`/`STARTING` runs.
- **P3/P4 (Decoupled Execution Worker):** Introduce a job queue + dedicated JMeter worker service so the Dockerized backend triggers JMeter without bundling JDK into the API container or exposing the Docker socket.
- **P4 (Frontend Build & Unit Tests):** Add automated Vitest/React Testing Library tests for `BottleneckAnalysisSection` and `PerformanceTrendsSection` in CI alongside backend tests.
