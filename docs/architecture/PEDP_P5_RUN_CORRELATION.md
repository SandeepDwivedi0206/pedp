# PEDP P5 — Run-Level Telemetry Correlation & Shared Timeline

## 1. Correlation Identity

Every PEDP execution has a durable `run_id` (`perf_runs.run_id`). JMeter runs propagate `X-PEDP-Run-Id: <run_id>` on outbound requests, and instrumented applications tag spans/metrics with `pedp.test_run_id` / `pedp_run_id`.

---

## 2. Four-Tier Correlation Classification

`backend/src/observability/runCorrelationService.js` evaluates explicit evidence and assigns one of four deterministic levels:

| Level | Confidence | Criteria | Interpretation |
|---|---|---|---|
| `exact` | `0.98` | Provider metrics or trace spans carry an explicit `pedp_run_id` or `pedp.test_run_id` tag matching `run_id` | Signals demonstrably originated during this PEDP run; corroborating domain evidence still required for root-cause confirmation |
| `strong_mapping` | `0.85` | Verified PEDP Application + Environment -> Provider Service + Env mapping with datapoints inside the UTC run window | High alignment, though concurrent non-PEDP traffic on the shared service is possible |
| `approximate_time_window` | `0.45` | Telemetry fell within the UTC run window without a verified service mapping or run tag | Temporal overlap only; never treated as proven causation |
| `unavailable` | `0.00` | No valid run timestamps or zero provider datapoints returned | Telemetry unavailable for this run |

---

## 3. Execution Windows (UTC)

`computeExecutionWindows()` derives deterministic UTC intervals from the run record, its sealed `ExecutionContract`, and optional mapping `timeOffsetSec` / padding:
- `preparation`: `[start - paddingBefore, start]`
- `warmUp`: `[start, start + warmUpSec]`
- `steadyState`: `[warmUpEnd, end - coolDownSec]`
- `coolDown`: `[end - coolDownSec, end]`
- `complete`: `[start, end]`
- `stages[]`: Ordered intervals for every sequential stage in a P4.1/P4.2 multi-stage workload.

---

## 4. Shared Timeline Alignment (`telemetryTimeAligner.js`)

`alignRunTimeline()` buckets JMeter canonical JTL samples and normalized provider telemetry onto a shared UTC timeline (`bucketSizeSec` auto-selected between 5s and 60s, or caller-specified):
- Aligns `jmeterThroughputRps`, `jmeterP95LatencyMs`, `jmeterErrorRatePct`, `jmeterActiveVus` alongside `appThroughputRps`, `appLatencyP95Ms`, `appErrorRatePct`, `cpuUtilizationPct`, `memoryUtilizationPct`, `dbActiveConnections`, `dbPoolUtilizationPct`, `dbQueryLatencyMs`, `runtimeEventLoopLagMs`, and `runtimeHeapUsedMb`.
- Tags every bucket with its execution `phase` (`preparation`, `warm_up`, `steady_state`, `cool_down`, `post_window`).
- Leaves missing telemetry buckets as `null` (`spanGaps: false` in Chart.js) so gaps are visibly distinguished from zero.

---

## 5. Baseline vs. Current Run Comparison

`GET /api/observability/runs/:runId/summary?baselineRunId=<id>` compares two historical run snapshots side-by-side and computes absolute and percentage deltas across JMeter throughput, JMeter p95, error rate, APM p95, CPU, memory, target DB pool saturation, DB query latency, and Node.js event-loop lag.
