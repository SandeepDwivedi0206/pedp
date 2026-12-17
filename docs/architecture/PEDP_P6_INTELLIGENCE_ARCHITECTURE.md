# PEDP P6 — Performance Intelligence Architecture

## 1. Architectural Overview

PEDP P6 elevates the Performance Engineering Demo Platform into an automated, evidence-based Performance Intelligence platform while strictly preserving P1–P5 boundaries:

- **Single Authoritative Execution Manager:** `testExecutionService.js` remains the sole JMeter orchestrator. Post-completion intelligence runs asynchronously (`intelligenceService.onRunCompleted`) and can never alter a run's execution state (`COMPLETED`/`FAILED`/`CANCELLED`).
- **Strict Separation of Deterministic Analysis vs. Advisory AI:**
  1. `analysisContextBuilder.js` collects immutable run metadata, JTL time-series, versioned baselines (`perf_baselines`), P3 SLA profiles (`perf_sla_profiles`), and P5 historical observability snapshots/metrics/traces (`perf_telemetry_*`).
  2. Deterministic services compute baseline compatibility (`baselineAnalysisService.js`), regressions (`regressionDetectionService.js` + 8 detectors), time-series anomalies (`anomalyDetectionService.js`), cross-domain bottlenecks (`bottleneckAnalysisService.js`), SLA impact (`slaImpactService.js`), transparent performance score (`performanceScoringService.js`), and evidence-backed recommendations (`recommendationService.js`).
  3. Only *after* deterministic findings and the immutable evidence catalog (`EVID-001..N`) are finalized does optional AI-assisted RCA (`ai/evidenceGroundedAnalyzer.js`) run against a minimized, sanitized context.
  4. All verdicts and CI performance gates are 100% deterministic — AI can never override a verdict or gate decision.

---

## 2. Durable Analysis Orchestration State Machine

`analysisOrchestrator.js` persists every analysis run through explicit states in `perf_analysis_runs`:

`QUEUED -> COLLECTING_CONTEXT -> RUNNING_DETERMINISTIC_ANALYSIS -> RUNNING_AI_ANALYSIS -> COMPLETED | PARTIAL | FAILED`

- **Idempotency:** Each analysis request computes a SHA-256 `config_hash` covering `(runId, baselineRunId, allowIncompatibleOverride, slaProfileKey, enableAi, thresholdOverrides, algorithmVersion, configVersion)`. Repeated requests with identical config return the persisted analysis unless `forceNewVersion: true`.
- **Duplicate Job Guard:** Partial unique index `uq_perf_analysis_active_claim` prevents overlapping concurrent analyses on the same `(run_id, config_hash)`.
- **Crash / Restart Recovery:** On backend startup, `reconcileInterruptedAnalyses()` marks any interrupted in-flight analyses `FAILED` so they can be retried cleanly without leaving stuck claims.
- **Version Preservation & Immutability:** Re-running analysis creates `analysis_version = N + 1` while preserving prior versions; PostgreSQL `BEFORE UPDATE` triggers prevent tampering with historical evidence, findings, scores, and baseline comparisons.

---

## 3. PostgreSQL Schema (`008_perf_intelligence_foundation.sql`)

| Table | Responsibility |
|---|---|
| `perf_analysis_runs` | Versioned analysis lifecycle, verdict, score, AI status, sanitized context, state history |
| `perf_analysis_baseline_comparisons` | Compatibility checks, metric & endpoint deltas, statistical p-values & limitations |
| `perf_analysis_evidence` | Normalized cross-domain `EVID-*` catalog across JMeter, APM, Infra, DB, Runtime, Traces, SLA |
| `perf_analysis_findings` | Structured `regression`, `anomaly`, `bottleneck`, and `sla_violation` records |
| `perf_analysis_hypotheses` | Deterministic (`statistical_evidence`) and AI-assisted (`ai_advisory`) hypotheses |
| `perf_analysis_recommendations` | Prioritized evidence-backed engineering actions with validation experiments |
| `perf_analysis_scores` | Transparent 8-component deterministic scorecard with missing-domain exclusion |
