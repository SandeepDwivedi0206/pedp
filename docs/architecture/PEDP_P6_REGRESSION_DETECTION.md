# PEDP P6 — Baseline Compatibility, Regression & Statistical Anomaly Detection

## 1. Historical Baseline Compatibility Validation

`baselineAnalysisService.js` validates 10 dimensions before flagging regressions:
- **Blocking Dimensions:** `application_identity`, `environment`, `workload_pattern`, `load_model`, `execution_engine`, VU/RPS delta > 35%, or differing workload/journey keys.
- **Partial-Compatibility Warnings:** VU/RPS delta 15–35%, workload definition version change, journey version change, dataset checksum/version change, or execution duration delta > 50%.
- **Classification Outcomes:** `compatible`, `partially_compatible`, `incompatible` (regression detection suppressed), `incompatible_override` (explicit opt-in `allowIncompatibleOverride: true` with visible warning), or `unavailable`.

---

## 2. Statistical Algorithms (`statisticalAnalysisService.js`)

| Algorithm | Module & Version | Purpose & Safeguards |
|---|---|---|
| **Welch Two-Sample Test + Cohen's d** | `compareTwoSamples` | Evaluates bucket time-series when \(n \ge 4\) per run; enforces minimum total request floor (`30`). When raw distributions are unavailable, reports `aggregate_only_no_distribution_test` and explicit limitations. |
| **Iglewicz & Hoaglin Modified Z-Score (MAD)** | `mad-modified-zscore-v1` | Robust outlier detection (`modifiedZ > 3.5`) for P95 latency spikes and error bursts. Safely ignores nulls and returns `[]` when `MAD === 0`. |
| **Rolling Moving Average & StdDev** | `rolling-ma-stddev-v1` | Detects localized error bursts (`|z| >= 2.5`) across sliding windows. |
| **Split-Window Mean-Shift Change-Point** | `split-window-changepoint-v1` | Identifies the exact bucket/timestamp where latency or resource degradation began (`minSegmentSize=2`, `minRelativeShiftPct>=25%`, `effectZ>=1.8`). |
| **OLS Linear Regression Trend** | `ols-linear-trend-v1` | Quantifies endurance heap/RSS growth slope, \(R^2\), and early-vs-late window delta (`n >= 5`). |
| **Coefficient of Variation (CV)** | `computeCoefficientOfVariation` | Flags throughput instability when `CV >= 0.35`. |

---

## 3. Deterministic Regression Detectors (`backend/src/intelligence/detectors/`)

1. `latencyRegressionDetector.js` — P95, P99, and average latency regressions (`warning` >= +10%, `major` >= +25%, `critical` >= +50%, ignoring sub-10 ms noise).
2. `throughputRegressionDetector.js` — Throughput degradation (`-10%` / `-25%` / `-40%`).
3. `errorRateAnomalyDetector.js` — Error rate delta regressions (`+0.5` / `+2.0` / `+5.0` pts), timeout spikes, and APM error corroboration.
4. `endpointRegressionDetector.js` — Per-endpoint P95 (`+15%` / `+30%` / `+50%`) and error surge regressions.
5. `resourceSaturationDetector.js` — Compute CPU, memory pressure, container restarts, network packet errors, and disk saturation.
6. `databaseBottleneckDetector.js` — Target PostgreSQL connection pool saturation, query latency regression, lock waits, deadlocks, and DB CPU.
7. `runtimeBottleneckDetector.js` — Node.js event-loop lag (`100 ms` / `250 ms`) and V8 GC pause duration (`50 ms` / `150 ms`).
8. `memoryGrowthDetector.js` — Sustained endurance heap/RSS growth (`+15%` / `+35%`).

All thresholds automatically integrate with configured P3 SLA profiles (`perf_sla_profiles`) without contradicting SLA targets.
