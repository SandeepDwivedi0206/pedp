/**
 * PEDP P6 — Deterministic Throughput Regression Detector
 */

const { ALGORITHM_VERSION, FINDING_SEVERITIES, STATISTICAL_FLOORS } = require('../intelligencePolicy');
const { toFinite, round } = require('../statisticalAnalysisService');

function detectThroughputRegressions({ baselineComparison, thresholds, observationWindow, registerEvidence }) {
  const findings = [];
  if (!baselineComparison?.compatibility?.comparable) return findings;

  const delta = baselineComparison.metricDeltas?.throughputRps;
  if (!delta || !delta.comparable || delta.percentageDelta === null) return findings;

  const dropPct = -Number(delta.percentageDelta);
  const absDrop = -(toFinite(delta.absoluteDelta) ?? 0);
  if (absDrop < STATISTICAL_FLOORS.minAbsoluteThroughputDeltaRps) return findings;

  let severity = null;
  if (dropPct >= thresholds.throughputCriticalDropPct) severity = FINDING_SEVERITIES.CRITICAL;
  else if (dropPct >= thresholds.throughputMajorDropPct) severity = FINDING_SEVERITIES.MAJOR;
  else if (dropPct >= thresholds.throughputWarningDropPct) severity = FINDING_SEVERITIES.WARNING;
  if (!severity) return findings;

  const evidenceUid = registerEvidence({
    domain: 'jmeter',
    evidenceType: 'throughput_degradation',
    classification: 'observed_fact',
    metricName: 'throughputRps',
    observedValue: delta.currentValue,
    baselineValue: delta.baselineValue,
    unit: 'req/s',
    observationWindow,
    sourceProvider: 'jmeter',
    correlationLevel: 'exact',
    summaryText: `Throughput degraded from ${delta.baselineValue} req/s to ${delta.currentValue} req/s (-${round(dropPct, 2)}%).`,
    details: {
      statisticalSignificance: delta.statisticalSignificance,
      pValue: delta.pValue,
    },
  });

  findings.push({
    findingUid: 'reg-throughput-rps',
    findingType: 'regression',
    detectorName: 'throughputRegressionDetector',
    algorithmVersion: ALGORITHM_VERSION,
    category: 'Throughput Degradation',
    severity,
    title: `Achieved throughput degraded by -${round(dropPct, 2)}% vs baseline`,
    description: `Throughput dropped from ${delta.baselineValue} req/s (baseline ${baselineComparison.baselineRunId}) to ${delta.currentValue} req/s (-${round(absDrop, 2)} req/s).`,
    metricName: 'throughputRps',
    endpointName: null,
    baselineValue: delta.baselineValue,
    observedValue: delta.currentValue,
    absoluteDelta: round(delta.absoluteDelta, 2),
    percentageDelta: delta.percentageDelta,
    thresholdValue: -thresholds.throughputWarningDropPct,
    unit: 'req/s',
    observationWindow,
    evidenceRefs: [evidenceUid],
    dataCoverage: 'available',
    confidenceLevel: delta.confidenceLevel || 'medium',
    details: {
      baselineRunId: baselineComparison.baselineRunId,
      statisticalSignificance: delta.statisticalSignificance,
      pValue: delta.pValue,
    },
  });

  return findings;
}

module.exports = { detectThroughputRegressions };
