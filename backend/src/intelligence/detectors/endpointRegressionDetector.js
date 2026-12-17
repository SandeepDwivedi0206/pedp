/**
 * PEDP P6 — Endpoint-Specific Regression Detector
 * Identifies individual API endpoints whose P95 latency or error rate regressed
 * materially against a compatible baseline.
 */

const { ALGORITHM_VERSION, FINDING_SEVERITIES, STATISTICAL_FLOORS } = require('../intelligencePolicy');
const { toFinite, round } = require('../statisticalAnalysisService');

function slug(str) {
  return String(str || 'endpoint')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function detectEndpointRegressions({ baselineComparison, thresholds, observationWindow, registerEvidence }) {
  const findings = [];
  if (!baselineComparison?.compatibility?.comparable) return findings;

  const endpointDeltas = Array.isArray(baselineComparison.endpointDeltas) ? baselineComparison.endpointDeltas : [];

  for (const ep of endpointDeltas) {
    // 1. Endpoint P95 latency regression
    const p95 = ep.p95;
    if (p95 && p95.comparable && p95.percentageDelta !== null) {
      const absDelta = toFinite(p95.absoluteDelta);
      const pctDelta = toFinite(p95.percentageDelta);
      if (absDelta !== null && absDelta >= STATISTICAL_FLOORS.minAbsoluteLatencyDeltaMs) {
        let severity = null;
        if (pctDelta >= thresholds.endpointLatencyCriticalPct) severity = FINDING_SEVERITIES.CRITICAL;
        else if (pctDelta >= thresholds.endpointLatencyMajorPct) severity = FINDING_SEVERITIES.MAJOR;
        else if (pctDelta >= thresholds.endpointLatencyWarningPct) severity = FINDING_SEVERITIES.WARNING;

        if (severity) {
          const evidenceUid = registerEvidence({
            domain: 'jmeter',
            evidenceType: 'endpoint_latency_regression',
            classification: 'observed_fact',
            metricName: 'endpoint.p95Ms',
            endpointName: ep.endpoint,
            observedValue: p95.currentValue,
            baselineValue: p95.baselineValue,
            unit: 'ms',
            observationWindow,
            sourceProvider: 'jmeter',
            correlationLevel: 'exact',
            summaryText: `Endpoint "${ep.endpoint}" P95 latency regressed from ${p95.baselineValue} ms to ${p95.currentValue} ms (+${pctDelta}%).`,
            details: { baselineSamples: ep.baselineSamples, currentSamples: ep.currentSamples },
          });

          findings.push({
            findingUid: `reg-endpoint-p95-${slug(ep.endpoint)}`,
            findingType: 'regression',
            detectorName: 'endpointRegressionDetector',
            algorithmVersion: ALGORITHM_VERSION,
            category: 'Endpoint Regression',
            severity,
            title: `Endpoint regression: ${ep.endpoint} P95 +${pctDelta}%`,
            description: `Endpoint "${ep.endpoint}" P95 latency increased from ${p95.baselineValue} ms to ${p95.currentValue} ms (+${round(absDelta, 2)} ms across ${ep.currentSamples ?? '?'} samples).`,
            metricName: 'endpoint.p95Ms',
            endpointName: ep.endpoint,
            baselineValue: p95.baselineValue,
            observedValue: p95.currentValue,
            absoluteDelta: round(absDelta, 2),
            percentageDelta: pctDelta,
            thresholdValue: thresholds.endpointLatencyWarningPct,
            unit: 'ms',
            observationWindow,
            evidenceRefs: [evidenceUid],
            dataCoverage: 'available',
            confidenceLevel: (ep.currentSamples ?? 0) >= STATISTICAL_FLOORS.minSamplesForSignificance ? 'high' : 'low',
            details: { baselineSamples: ep.baselineSamples, currentSamples: ep.currentSamples },
          });
        }
      }
    }

    // 2. Endpoint Error Rate regression
    if (ep.errorDeltaPts !== null && ep.errorDeltaPts >= thresholds.errorRateWarningDeltaPts) {
      const severity =
        ep.errorDeltaPts >= thresholds.errorRateCriticalDeltaPts
          ? FINDING_SEVERITIES.CRITICAL
          : ep.errorDeltaPts >= thresholds.errorRateMajorDeltaPts
            ? FINDING_SEVERITIES.MAJOR
            : FINDING_SEVERITIES.WARNING;
      const evidenceUid = registerEvidence({
        domain: 'jmeter',
        evidenceType: 'endpoint_error_regression',
        classification: 'observed_fact',
        metricName: 'endpoint.errorPct',
        endpointName: ep.endpoint,
        observedValue: ep.currentErrorPct,
        baselineValue: ep.baselineErrorPct,
        unit: '%',
        observationWindow,
        sourceProvider: 'jmeter',
        correlationLevel: 'exact',
        summaryText: `Endpoint "${ep.endpoint}" error rate increased from ${ep.baselineErrorPct}% to ${ep.currentErrorPct}% (+${ep.errorDeltaPts} pts).`,
      });
      findings.push({
        findingUid: `reg-endpoint-err-${slug(ep.endpoint)}`,
        findingType: 'regression',
        detectorName: 'endpointRegressionDetector',
        algorithmVersion: ALGORITHM_VERSION,
        category: 'Endpoint Errors',
        severity,
        title: `Endpoint error surge: ${ep.endpoint} (+${ep.errorDeltaPts} pts)`,
        description: `Endpoint "${ep.endpoint}" error rate rose from ${ep.baselineErrorPct}% to ${ep.currentErrorPct}%.`,
        metricName: 'endpoint.errorPct',
        endpointName: ep.endpoint,
        baselineValue: ep.baselineErrorPct,
        observedValue: ep.currentErrorPct,
        absoluteDelta: ep.errorDeltaPts,
        percentageDelta: null,
        thresholdValue: thresholds.errorRateWarningDeltaPts,
        unit: '%',
        observationWindow,
        evidenceRefs: [evidenceUid],
        dataCoverage: 'available',
        confidenceLevel: 'high',
        details: { baselineSamples: ep.baselineSamples, currentSamples: ep.currentSamples },
      });
    }
  }

  return findings;
}

module.exports = { detectEndpointRegressions };
