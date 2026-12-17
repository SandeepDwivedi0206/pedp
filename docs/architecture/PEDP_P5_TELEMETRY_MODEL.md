# PEDP P5 — Canonical Telemetry Data Model

## 1. Normalized Metric Point (`perf_telemetry_metrics`)

Every telemetry datapoint persisted or returned by PEDP follows one vendor-neutral schema:

```json
{
  "domain": "apm | infrastructure | database | runtime",
  "metricName": "apm.latency.p95",
  "unit": "ms",
  "aggregation": "p95",
  "timestampUtc": "2026-12-17T10:00:30.000Z",
  "value": 240.0,
  "availability": "available | partial | unavailable | unsupported",
  "dimensions": { "service": "billing-service", "resource_name": "GET_/api/claims" },
  "dimensionsHash": "<sha256>"
}
```

### Statistical & Normalization Rules
1. **UTC Timestamps:** Numeric seconds, milliseconds, nanoseconds, and ISO strings are normalized to UTC ISO-8601.
2. **Unit Conversions:** Time (`ns`/`us`/`s` -> `ms`), memory (`bytes`/`KB`/`GB` -> `MB`), network throughput (`bytes/s` -> `KB/s`), ratios (`ratio` -> `percent`).
3. **Unavailable vs. Zero:** A measured `0` carries `value: 0, availability: "available"`. Missing or empty provider responses carry `value: null, availability: "unavailable"`.
4. **Percentile Integrity:** Percentile metrics (`p50`, `p90`, `p95`, `p99`) are flagged `isPercentile: true`. `summarizeMetricSeries()` sets `avg: null` and exposes `peak` (max observed bucket percentile), `min`, and `latest` — **never** averaging percentiles across buckets.

---

## 2. Immutable Historical Telemetry Snapshots (`perf_telemetry_snapshots`)

- Each completed or partial collection appends a new immutable row to `perf_telemetry_snapshots` capturing `execution_windows_json`, `summary_json`, `bottleneck_indicators_json`, `coverage_json`, and `correlation_json`.
- A PostgreSQL `BEFORE UPDATE` trigger (`trg_perf_telemetry_snapshots_immutable`) rejects any attempt to overwrite historical snapshots.
- Historical run dashboards always read persisted snapshots — never live host metrics.

---

## 3. Normalized Distributed Trace Span (`perf_telemetry_traces`)

```json
{
  "traceId": "tr-99887766",
  "spanId": "sp-112233",
  "parentSpanId": null,
  "serviceName": "billing-service",
  "operationName": "express.request",
  "resourceName": "POST /api/payments",
  "startTimestampUtc": "2026-12-17T10:00:30.000Z",
  "durationMs": 185.0,
  "status": "error",
  "isError": true,
  "correlationLevel": "exact",
  "providerUrl": "https://app.datadoghq.com/apm/traces?query=trace_id%3Atr-99887766",
  "attributes": { "http.method": "POST", "http.status_code": "503", "pedp.test_run_id": "load-20261217-run1" }
}
```

Sensitive attributes (`authorization`, `cookie`, `password`, `token`, `request.body`, `response.body`, `db.statement`, SQL parameters) are strictly stripped before persistence or API serialization.

---

## 4. Evidence-Based Bottleneck Indicators

Every deterministic indicator emitted by `bottleneckEvidenceService.js` records:
- `id`, `title`, `severity` (`warning` | `critical`)
- `classification`: `observed_fact` | `correlation` | `possible_bottleneck` | `confirmed_bottleneck`
- `metric`, `observedValue`, `unit`, `threshold`
- `observationWindow`, `runId`, `dataAvailability`, `supportingTelemetry`, `explanation`

`confirmed_bottleneck` requires strong/exact run correlation **and** direct saturation + corroborating wait/latency evidence — temporal correlation alone is capped at `correlation`.
