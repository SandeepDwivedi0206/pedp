/**
 * PEDP P6 — Deterministic Latency Regression Detector
 * Detects p95, p99, and average latency regressions vs compatible baseline.
 */

const { ALGORITHM_VERSION, FINDING_SEVERITIES, STATISTICAL_FLOORS } = require('../intelligencePolicy');
const { toFinite, round } = require('../statisticalAnalysisService');

function classifyLatencySeverity(pctDelta, thresholds) {
  if (pctDelta >= thresholds.latencyCriticalPct) return FINDING_SEVERITIES.CRITICAL;
  if (pctDelta >= thresholds.latencyMajorPct) return FINDING_SEVERITIES.MAJOR;
  if (pctDelta >= thresholds.latencyWarningPct) return FINDING_SEVERITIES.WARNING;
  return null;
}

function detectLatencyRegressions({ run, baselineComparison, thresholds, observationWindow, registerEvidence }) {
  const findings = [];
  if (!baselineComparison?.compatibility?.comparable) return findings;

  const specs = [
    { key: 'p95ResponseTimeMs', label: 'P95 response time', uid: 'reg-latency-p95' },
    { key: 'p99ResponseTimeMs', label: 'P99 response time', uid: 'reg-latency-p99' },
    { key: 'avgResponseTimeMs', label: 'Average response time', uid: 'reg-latency-avg' },
  ];

  for (const spec of specs) {
    const delta = baselineComparison.metricDeltas?.[spec.key];
    if (!delta || !delta.comparable || delta.percentageDelta === null) continue;
    const absDelta = toFinite(delta.absoluteDelta);
    const pctDelta = toFinite(delta.percentageDelta);
    if (absDelta === null || absDelta < STATISTICAL_FLOORS.minAbsoluteLatencyDeltaMs) continue;

    const severity = classifyLatencySeverity(pctDelta, thresholds);
    if (!severity) continue;

    const evidenceUid = registerEvidence({
      domain: 'jmeter',
      evidenceType: 'latency_regression',
      classification: 'observed_fact',
      metricName: spec.key,
      observedValue: delta.currentValue,
      baselineValue: delta.baselineValue,
      unit: 'ms',
      observationWindow,
      sourceProvider: 'jmeter',
      correlationLevel: 'exact',
      summaryText: `${spec.label} regressed from ${delta.baselineValue} ms to ${delta.currentValue} ms (+${pctDelta}%, +${round(absDelta, 2)} ms).`,
      details: {
        statisticalSignificance: delta.statisticalSignificance,
        pValue: delta.pValue,
        sampleSizeBaseline: delta.sampleSizeBaseline,
        sampleSizeCurrent: delta.sampleSizeCurrent,
      },
    });

    findings.push({
      findingUid: spec.uid,
      findingType: 'regression',
      detectorName: 'latencyRegressionDetector',
      algorithmVersion: ALGORITHM_VERSION,
      category: 'Latency Regression',
      severity,
      title: `${spec.label} regressed by +${pctDelta}% vs baseline`,
      description: `${spec.label} increased from ${delta.baselineValue} ms (baseline ${baselineComparison.baselineRunId}) to ${delta.currentValue} ms (+${round(absDelta, 2)} ms / +${pctDelta}%).`,
      metricName: spec.key,
      endpointName: null,
      baselineValue: delta.baselineValue,
      observedValue: delta.currentValue,
      absoluteDelta: round(absDelta, 2),
      percentageDelta: pctDelta,
      thresholdValue: thresholds.latencyWarningPct,
      unit: 'ms',
      observationWindow,
      evidenceRefs: [evidenceUid],
      dataCoverage: 'available',
      confidenceLevel: delta.confidenceLevel || 'medium',
      details: {
        baselineRunId: baselineComparison.baselineRunId,
        statisticalSignificance: delta.statisticalSignificance,
        pValue: delta.pValue,
        limitation: delta.limitation,
      },
    });
  }

  return findings;
}

module.exports = { detectLatencyRegressions };
