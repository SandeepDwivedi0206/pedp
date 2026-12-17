# PEDP P6 — Evidence-Based Root Cause Analysis Architecture

## 1. Epistemological Separation: Facts vs. Hypotheses

PEDP P6 strictly separates measured facts from interpretive hypotheses at the database, API, report, and dashboard layers:

- **Verified Facts (`perf_analysis_evidence`):** Directly measured JMeter KPIs, time-series change-points, P5 APM/Infra/Database/Runtime metrics, distributed trace spans, and SLA threshold evaluations.
- **Deterministic Cross-Domain Hypotheses (`source = 'deterministic'`, `confidenceType = 'statistical_evidence'`):** Synthesized by `bottleneckAnalysisService.js` when multiple telemetry domains align across the correlated run window (e.g., API latency regression + target PostgreSQL pool saturation + slow `pg.query` spans).
- **AI-Assisted Advisory Hypotheses (`source = 'ai_assisted'`, `confidenceType = 'ai_advisory'`):** Optional interpretive summaries produced by `ai/evidenceGroundedAnalyzer.js` strictly from the finalized evidence catalog.

---

## 2. Confidence Semantics

| Confidence Type | Meaning | Authority |
|---|---|---|
| `statistical_evidence` | Derived from deterministic measurements, sample sizes, statistical tests, and P5 correlation quality (`exact`, `strong_mapping`, `approximate_time_window`) | Authoritative for findings, scoring, SLA impact, and CI gates |
| `ai_advisory` | Model-generated interpretive confidence bounded by deterministic evidence grounding | Strictly advisory — displayed separately, never overrides verdicts or CI gates |

---

## 3. Evidence-Grounded AI Validation Pipeline

1. **Context Minimization:** `buildMinimizedAiContext()` passes only aggregate KPIs, sanitized finding titles, `EVID-*` summaries, and missing-domain indicators — zero credentials, cookies, payloads, or raw DB rows.
2. **Strict JSON Schema Validation (`aiResponseValidator.js`):** Rejects non-JSON, malformed objects, missing required fields, or invalid confidence enums.
3. **Hallucination / Evidence Grounding Gate (`hypothesisValidator.js`):** Cross-checks every `supportingEvidence` and `contradictingEvidence` ID against the exact `EVID-*` catalog from deterministic analysis. Any hypothesis citing an unknown ID or citing zero evidence when evidence exists is **rejected**.
4. **Deterministic Fallback:** On AI outage, timeout, HTTP 429, invalid JSON, or rejected evidence citations, `perf_analysis_runs` records `ai_status = 'fallback' | 'rejected_validation'` and preserves the complete deterministic analysis intact.
