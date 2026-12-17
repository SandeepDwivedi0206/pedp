# PEDP P5 — Observability Troubleshooting & Failure Handling

## 1. Common Failure Modes & Resolutions

| Symptom / Error Code | Cause | Resolution |
|---|---|---|
| `PROVIDER_AUTH_ERROR` (HTTP 401/403) | Invalid `DD-API-KEY` or `DD-APPLICATION-KEY`, wrong Datadog site, or missing `timeseries_query` / `apm_read` scope | Verify regional site matches your Datadog account and rotate credentials via `PUT /api/observability/providers/:id` |
| `PROVIDER_CIRCUIT_OPEN` | Consecutive upstream failures exceeded `PEDP_OBS_CIRCUIT_THRESHOLD` | Check **Collection Health** panel; wait for `PEDP_OBS_CIRCUIT_RESET_MS` cooldown or resolve upstream outage then run **Health Check** |
| `PROVIDER_RATE_LIMIT` (HTTP 429) | Datadog query rate quota reached | Lower `PEDP_OBS_MAX_CONCURRENCY` or increase `PEDP_OBS_COLLECTION_INTERVAL_MS` |
| `PROVIDER_TIMEOUT` | Upstream query exceeded `PEDP_OBS_QUERY_TIMEOUT_MS` | Narrow run window or increase `PEDP_OBS_QUERY_TIMEOUT_MS` |
| `PROVIDER_REDIRECT_BLOCKED` | Upstream returned HTTP 3xx redirect | PEDP blocks redirects for SSRF safety; confirm valid allowlisted Datadog site |
| Collection status `PARTIAL` | Some domains (e.g. APM) succeeded while others (e.g. DBM or Runtime) returned errors or empty series | Inspect `partialErrors` on `GET /api/observability/runs/:runId/collection-status`; verify Datadog DBM / `DD_RUNTIME_METRICS_ENABLED` on target service |
| Metrics show `Unavailable` instead of `0` | Datadog returned no series for that metric/tag selector | Expected behavior — PEDP never fabricates zero for missing data. Verify `providerService`, `providerEnv`, `infraEntities`, and `dbConfig` tags |
| Correlation shows `approximate_time_window` | No application/service mapping or `pedp.test_run_id` tag matched | Create a mapping in **Providers & Mappings** and tag spans with `X-PEDP-Run-Id` |
| Duplicate collection returned `SKIPPED` | An identical `(runId, providerId, windowStart, windowEnd)` collection is already running | Expected idempotency protection via `uq_perf_telemetry_active_claim` |

---

## 2. Execution Isolation Guarantee

- If Datadog is unreachable, misconfigured, rate-limited, or times out, **JMeter load execution continues uninterrupted** and its final status (`COMPLETED`, `FAILED`, or `CANCELLED`) is determined solely by JMeter exit code, Safety Threshold Guard, JTL integrity, and HTML report verification.
- Once Datadog connectivity is restored, operators can click **Collect Telemetry** (or call `POST /api/observability/runs/:runId/collect`) to attach an immutable historical telemetry snapshot to the completed run.

---

## 3. Known Limitations (P5)

- **Active Provider:** Datadog is the implemented production provider in P5. The registry (`observabilityRegistry.js`) supports future Prometheus, OpenTelemetry, and Dynatrace adapters without schema changes.
- **Database Monitoring:** Prioritizes PostgreSQL metrics (`postgresql.*`); other DB engines require administrator `customMetricQueries` overrides.
- **No LLM-Driven RCA:** P5 intentionally delivers deterministic, evidence-based bottleneck indicators only. Automated AI root-cause analysis belongs to a later milestone (P6+).
- **Trace Persistence Default:** `PEDP_OBS_PERSIST_TRACES` defaults to `false` unless explicitly enabled or requested via collection options; live fallback (`?liveFallback=true`) is available when persistence is off.
