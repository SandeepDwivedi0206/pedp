# PEDP P6 — Executive Performance Reporting & Deterministic CI/CD Gates

## 1. 15-Section Executive Performance Intelligence Report

Retrieve via `GET /api/intelligence/analysis/:analysisId/report?format=json|html|markdown`:
1. Executive Summary (deterministic verdict/headline separated from optional AI advisory summary)
2. Application and Environment
3. Workload Configuration
4. Execution Summary & Measured KPIs
5. Historical Baseline Comparison & Compatibility Checks
6. Statistical Analysis (Welch test p-values, sample sizes, change-points, MAD algorithms)
7. Regression Findings
8. Anomaly Findings
9. Observability Summary & Correlation Quality
10. Cross-Domain Bottleneck Evidence Catalog (`EVID-*`)
11. Root-Cause Hypotheses (explicitly separated from measured facts, with confidence type)
12. SLA / SLO Impact (P3 SLA profiles + bounded test-window disclaimer)
13. Evidence-Backed Recommendations & Suggested Validation Experiments
14. Data Coverage and Limitations
15. Analysis Version, Config Version & Algorithm Provenance

HTML exports include `@media print` styling for clean browser PDF generation (`Export HTML / Print PDF` button in the dashboard).

---

## 2. Deterministic CI/CD Performance Gates (`analysis/ci-gate.js`)

```bash
node analysis/ci-gate.js \
  --run-id <runId> \
  --api http://localhost:3001 \
  --use-intelligence \
  --fail-on-sla \
  --max-p95 500 \
  --max-p99 1200 \
  --max-error-rate 1.0 \
  --max-throughput-drop 15 \
  --out performance-gate
```

### Exit Codes & Determinism
- `0` — Gate **PASSED**
- `1` — Gate **FAILED** (critical finding, SLA violation, threshold breach, or non-COMPLETED run)
- `2` — Gate **ERROR** (unknown run, unreachable API, invalid CLI options)

AI availability, AI outages, or AI advisory hypotheses **never** alter CI gate pass/fail decisions (`deterministicGate: true`, `aiAuthorityOverGate: false`). Machine-readable `gate-summary.json` and `gate-summary.md` include failing reasons, evidence references (`evidenceRefs`), and supplementary advisory recommendations.
