# PEDP P5 — Enterprise Observability Architecture

## 1. Overview

PEDP P5 elevates the Performance Engineering Demo Platform into an observability-driven performance engineering system that correlates JMeter load execution with Application Performance Monitoring (APM), Infrastructure, Target Database, Node.js Runtime, and Distributed Trace telemetry.

Core architectural principles:
1. **Engine- and Vendor-Independent Domain Model:** Core services, persistence schemas, APIs, and React components consume canonical normalized metrics and traces — never vendor-specific payloads.
2. **Strict Execution Decoupling:** `testExecutionService.js` remains the single authoritative JMeter execution manager. Observability collection executes asynchronously and independently; a provider outage, timeout, rate limit, or circuit-breaker trip **never** blocks JMeter or alters a JMeter run's `COMPLETED`/`FAILED`/`CANCELLED` outcome.
3. **Measurement Integrity:** Unavailable metrics remain `null` with explicit `availability` states (`available`, `partial`, `unavailable`, `unsupported`) — never coerced to `0`. Percentiles are summarized by peak/min/latest across distribution buckets and are **never** averaged.
4. **Evidence over Speculation:** Deterministic bottleneck indicators strictly classify signals into `observed_fact`, `correlation`, `possible_bottleneck`, or `confirmed_bottleneck` without LLM guesswork and never claim causation from temporal overlap alone.

---

## 2. Backend Module Layout (`backend/src/observability/`)

| Module | Responsibility |
|---|---|
| `observabilityProvider.js` | `BaseObservabilityProvider` contract, domain enums, and canonical 47-metric catalog |
| `observabilityRegistry.js` | Extensible provider factory registry (`datadog` registered by default; supports future Prometheus/OpenTelemetry/Dynatrace adapters) |
| `observabilityConfig.js` | Env-backed collection/timeout/retry/circuit-breaker/retention limits & allowlisted Datadog sites |
| `observabilityErrors.js` | Typed errors (`ProviderAuthError`, `ProviderRateLimitError`, `ProviderTimeoutError`, `ProviderCircuitOpenError`, `ObservabilityValidationError`) with mandatory secret redaction |
| `telemetryValidator.js` | Provider config validation, SSRF base-URL blocking, safe curated metric override grammar, time-window validation |
| `telemetryNormalizer.js` | UTC timestamp normalization, deterministic unit conversion, percentile-safe aggregation, payload/secret stripping on spans |
| `runCorrelationService.js` | UTC execution windows (preparation, warm-up, steady state, cool-down, stages) & 4-tier correlation classification |
| `telemetryTimeAligner.js` | Aligns JMeter JTL buckets with APM, Infrastructure, Database, and Runtime telemetry onto one shared UTC timeline |
| `bottleneckEvidenceService.js` | Deterministic evidence-based bottleneck analyzer across CPU, DB pool/queries/locks, event-loop lag, memory growth, errors, and network |
| `providers/datadog/datadogClient.js` | Hardened HTTPS client with header-only auth, redirect blocking, exponential backoff+jitter retry, timeout, and stateful `CircuitBreaker` |
| `providers/datadog/datadogProvider.js` | Functional Datadog adapter (`GET /api/v1/validate`, `GET /api/v1/query`, `POST /api/v2/spans/events/search`) |
| `observabilityRepository.js` | PostgreSQL 16 CRUD with P1 AES-256-GCM credentials, atomic duplicate-claim guard, immutable snapshots, idempotent metrics, and sanitized audit trail |
| `telemetryCollector.js` | Bounded-concurrency, partial-failure-tolerant collector maintaining per-provider circuit breakers |
| `telemetryScheduler.js` | Managed periodic collection during active runs + final post-run collection + graceful shutdown |
| `metricQueryService.js` | Historical run snapshot retrieval, executive overview, Baseline-vs-Current comparison, historical application summaries |
| `traceQueryService.js` | Filtered normalized trace retrieval from persisted snapshots or controlled live fallback |
| `observabilityHealthService.js` | Provider health checks, circuit-breaker reporting, and operational telemetry diagnostics |
| `observabilityService.js` | Cohesive facade wired to `/api/observability`, `server.js`, and non-blocking `testExecutionService.js` hooks |
| `agent/nodeRuntimeAgent.js` | Optional zero-dependency Node.js runtime monitor (`perf_hooks.monitorEventLoopDelay` + GC `PerformanceObserver`) |

---

## 3. PostgreSQL Schema (`database/migrations/007_perf_observability_foundation.sql`)

Six strictly additive `perf_*` tables (preserving `claims`, `payments`, and all P1–P4.2 tables):
- `perf_observability_providers`
- `perf_observability_mappings`
- `perf_telemetry_collection_runs` (with unique partial index `uq_perf_telemetry_active_claim` preventing concurrent overlapping claims)
- `perf_telemetry_snapshots` (protected by `BEFORE UPDATE` immutability trigger `trg_perf_telemetry_snapshots_immutable`)
- `perf_telemetry_metrics` (idempotent `UNIQUE (snapshot_id, domain, metric_name, aggregation, timestamp_utc, dimensions_hash)`)
- `perf_telemetry_traces` (retention-controlled, payload-free, secret-free)

---

## 4. Security Boundaries

- **Credentials:** Encrypted at rest using the existing P1 AES-256-GCM infrastructure (`appConfigService.encryptSecret` / `decryptSecret`) or referenced via `env:VAR_NAME`. Never returned in API responses, never placed in query strings, never written to audit events.
- **Outbound SSRF Control:** Arbitrary provider `baseUrl` overrides are rejected; Datadog traffic is restricted strictly to documented HTTPS Datadog sites with `redirect: 'manual'` (3xx redirects blocked) and TLS validation enabled.
- **Query Safety:** Ordinary users cannot submit arbitrary provider query strings; administrator metric overrides are validated against a strict canonical metric + safe aggregation/tag grammar.
- **Database Isolation:** Target application PostgreSQL metrics are tagged `database_role: target_application_database` and scoped to the mapped target DB instance/host/name so PEDP's own PostgreSQL database is never conflated with the application under test.
