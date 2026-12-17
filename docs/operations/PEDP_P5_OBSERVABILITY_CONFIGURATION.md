# PEDP P5 — Observability Configuration & Retention Operations Guide

## 1. Environment Variables

All P5 observability parameters are configured via `.env` (see `.env.example`):

| Variable | Default | Description |
|---|---|---|
| `PEDP_OBS_COLLECTION_INTERVAL_MS` | `15000` | Periodic background telemetry collection interval during active JMeter runs (min 5000 ms) |
| `PEDP_OBS_QUERY_TIMEOUT_MS` | `10000` | Per-request timeout for outbound observability provider HTTP calls |
| `PEDP_OBS_MAX_CONCURRENCY` | `4` | Maximum concurrent metric queries per provider (capped 1–16) |
| `PEDP_OBS_RETRY_COUNT` | `2` | Maximum retry attempts on HTTP `429`, `5xx`, and network timeouts (capped 0–5) |
| `PEDP_OBS_RETRY_BASE_MS` | `400` | Base delay for exponential backoff with random jitter |
| `PEDP_OBS_CIRCUIT_THRESHOLD` | `5` | Consecutive provider errors before opening the circuit breaker |
| `PEDP_OBS_CIRCUIT_RESET_MS` | `60000` | Cooldown before transitioning an open circuit breaker to `HALF_OPEN` |
| `PEDP_OBS_METRICS_RETENTION_DAYS` | `90` | Retention period for historical `perf_telemetry_snapshots` & `perf_telemetry_metrics` |
| `PEDP_OBS_TRACES_RETENTION_DAYS` | `14` | Retention period for persisted `perf_telemetry_traces` |
| `PEDP_OBS_MAX_QUERY_WINDOW_SEC` | `86400` | Maximum permitted historical time range per API query (24 hours default) |
| `PEDP_OBS_MAX_RECORDS_PER_REQUEST` | `1000` | Pagination cap for metric/trace responses |
| `PEDP_OBS_PERSIST_TRACES` | `false` | Explicit opt-in for persisting normalized trace spans to PostgreSQL |
| `PEDP_OBS_DEFAULT_WINDOW_PADDING_SEC` | `60` | Default UTC window padding around execution start/end |

---

## 2. Retention & Baseline Protection

`backend/src/persistence/retentionService.js` enforces telemetry retention independently of run artifact cleanup:
- Snapshots and traces belonging to **active runs** (`QUEUED`, `STARTING`, `RUNNING`, `STOPPING`) are **never** purged.
- Snapshots and traces belonging to **baseline-referenced runs** (`perf_baselines`) are protected from deletion unless explicitly opted in (`includeBaselineReferenced: true`).
- Every retention cleanup is durably recorded in `perf_audit_events`.

---

## 3. Optional Node.js Runtime Instrumentation

Node.js applications do not expose event-loop lag or V8 GC pause metrics unless instrumented. PEDP ships an optional zero-dependency runtime monitor (`backend/src/observability/agent/nodeRuntimeAgent.js`):

```js
const { NodeRuntimeMonitoringAgent } = require('./observability/agent/nodeRuntimeAgent');
const agent = new NodeRuntimeMonitoringAgent({ sampleIntervalMs: 5000 }).start();
app.get('/internal/runtime-metrics', agent.expressHandler());
```

Or enable Datadog's built-in runtime metrics (`DD_RUNTIME_METRICS_ENABLED=true` with `dd-trace`). PEDP never auto-installs agents into external applications.
