# PEDP P6 — Cross-Domain Evidence & Transparent Scoring Model

## 1. Evidence Classification Hierarchy

Every evidence record (`EVID-001..N`) persisted in `perf_analysis_evidence` carries an explicit epistemological classification:

1. `observed_fact` — A single measured metric or anomaly crossed an explicit threshold or statistical test.
2. `correlation` — Two or more domain signals co-occurred within the same execution window under approximate time-window correlation.
3. `possible_bottleneck` — Elevated infrastructure, database, or runtime pressure coincided with application latency/error degradation under `exact` or `strong_mapping` correlation.
4. `confirmed_bottleneck` — Direct resource/pool saturation corroborated by multiple domain signals (e.g., pool utilization + query latency or slow DB trace spans) under strong/exact run correlation.

Temporal association alone is **never** promoted to `confirmed_bottleneck`.

---

## 2. Transparent Deterministic Performance Scorecard (`score-1.0.0`)

`performanceScoringService.js` evaluates 8 explainable components on a `0–100` scale:

| Component | Default Weight | Measured Inputs |
|---|---|---|
| `latency` | `0.25` | P95, P99, SLA P95 target, baseline latency delta % |
| `errorRate` | `0.20` | Measured error rate % and failed request count |
| `throughput` | `0.12` | Achieved RPS, baseline throughput delta %, SLA minimum RPS |
| `stability` | `0.10` | Throughput CV and detected regime change-point count |
| `slaCompliance` | `0.13` | Ratio of passed vs. evaluated P3 SLA profile targets |
| `resourceUtilization` | `0.08` | Peak CPU % and peak memory % from P5 telemetry |
| `databaseHealth` | `0.07` | Target DB pool utilization, query latency, lock waits |
| `runtimeHealth` | `0.05` | Node.js event-loop lag and V8 GC pause duration |

### Missing-Data Integrity Guarantee
Unavailable domains are **excluded from the weighted denominator** and explicitly listed in `unavailableComponents` alongside `dataCompletenessPct`. Missing telemetry or unconfigured SLAs never default to `100` and never silently inflate the overall score.
