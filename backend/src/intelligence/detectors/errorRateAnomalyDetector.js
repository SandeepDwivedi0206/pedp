/**
 * PEDP P6 — Deterministic Error Rate & Timeout Anomaly Detector
 */

const { ALGORITHM_VERSION, FINDING_SEVERITIES } = require('../intelligencePolicy');
const { toFinite, round } = require('../statisticalAnalysisService');

function detectErrorRateRegressions({ run, baselineComparison, telemetry, thresholds, observationWindow, registerEvidence }) {
  const findings = [];
  const curErr = toFinite(run?.summary?.errorRatePct);
  const delta = baselineComparison?.compatibility?.comparable
    ? baselineComparison.metricDeltas?.errorRatePct
    : null;

  // 1. Baseline error rate delta regression
  if (delta && delta.comparable && toFinite(delta.absoluteDelta) !== null) {
    const deltaPts = Number(delta.absoluteDelta);
    let severity = null;
    if (deltaPts >= thresholds.errorRateCriticalDeltaPts) severity = FINDING_SEVERITIES.CRITICAL;
    else if (deltaPts >= thresholds.errorRateMajorDeltaPts) severity = FINDING_SEVERITIES.MAJOR;
    else if (deltaPts >= thresholds.errorRateWarningDeltaPts) severity = FINDING_SEVERITIES.WARNING;

    if (severity) {
      const evidenceUid = registerEvidence({
        domain: 'jmeter',
        evidenceType: 'error_rate_regression',
        classification: 'observed_fact',
        metricName: 'errorRatePct',
        observedValue: delta.currentValue,
        baselineValue: delta.baselineValue,
        unit: '%',
        observationWindow,
        sourceProvider: 'jmeter',
        correlationLevel: 'exact',
        summaryText: `Error rate increased from ${delta.baselineValue}% to ${delta.currentValue}% (+${round(deltaPts, 2)} percentage points).`,
      });

      findings.push({
        findingUid: 'reg-error-rate',
        findingType: 'regression',
        detectorName: 'errorRateAnomalyDetector',
        algorithmVersion: ALGORITHM_VERSION,
        category: 'Reliability Regression',
        severity,
        title: `Error rate increased by +${round(deltaPts, 2)} percentage points vs baseline`,
        description: `Measured error rate rose from ${delta.baselineValue}% (baseline ${baselineComparison.baselineRunId}) to ${delta.currentValue}% (${run?.summary?.errorCount ?? 0} failed requests).`,
        metricName: 'errorRatePct',
        endpointName: null,
        baselineValue: delta.baselineValue,
        observedValue: delta.currentValue,
        absoluteDelta: round(deltaPts, 3),
        percentageDelta: delta.percentageDelta,
        thresholdValue: thresholds.errorRateWarningDeltaPts,
        unit: '%',
        observationWindow,
        evidenceRefs: [evidenceUid],
        dataCoverage: 'available',
        confidenceLevel: delta.confidenceLevel || 'high',
        details: { errorCount: run?.summary?.errorCount ?? null },
      });
    }
  } else if (curErr !== null && curErr >= (thresholds.slaMaxErrorRatePct ?? 1.0)) {
    // Absolute error elevation when no comparable baseline exists
    const threshold = thresholds.slaMaxErrorRatePct ?? 1.0;
    const severity = curErr >= 5 ? FINDING_SEVERITIES.CRITICAL : curErr >= 2 ? FINDING_SEVERITIES.MAJOR : FINDING_SEVERITIES.WARNING;
    const evidenceUid = registerEvidence({
      domain: 'jmeter',
      evidenceType: 'error_rate_elevated',
      classification: 'observed_fact',
      metricName: 'errorRatePct',
      observedValue: curErr,
      baselineValue: null,
      unit: '%',
      observationWindow,
      sourceProvider: 'jmeter',
      correlationLevel: 'exact',
      summaryText: `Observed error rate was ${curErr}% (${run?.summary?.errorCount ?? 0} errors), exceeding ${threshold}%.`,
    });

    findings.push({
      findingUid: 'reg-error-rate-absolute',
      findingType: 'regression',
      detectorName: 'errorRateAnomalyDetector',
      algorithmVersion: ALGORITHM_VERSION,
      category: 'Reliability',
      severity,
      title: `Elevated error rate observed (${curErr}%)`,
      description: `Error rate reached ${curErr}% (${run?.summary?.errorCount ?? 0} failed of ${run?.summary?.totalRequests ?? 0} requests), above threshold ${threshold}%.`,
      metricName: 'errorRatePct',
      endpointName: null,
      baselineValue: null,
      observedValue: curErr,
      absoluteDelta: round(curErr - threshold, 3),
      percentageDelta: null,
      thresholdValue: threshold,
      unit: '%',
      observationWindow,
      evidenceRefs: [evidenceUid],
      dataCoverage: 'available',
      confidenceLevel: 'high',
      details: { errorCount: run?.summary?.errorCount ?? null },
    });
  }

  // 2. Timeout indicator (HTTP 408 / 504 / timeout count if recorded in summary or APM)
  const timeoutCount = toFinite(run?.summary?.timeoutCount ?? run?.summary?.statusCodes?.['504'] ?? run?.summary?.statusCodes?.['408']);
  const totalReq = toFinite(run?.summary?.totalRequests);
  if (timeoutCount !== null && totalReq && totalReq > 0) {
    const timeoutRatePct = round((timeoutCount / totalReq) * 100, 3);
    if (timeoutRatePct >= thresholds.timeoutRateWarningPct) {
      const evidenceUid = registerEvidence({
        domain: 'jmeter',
        evidenceType: 'timeout_rate_elevated',
        classification: 'observed_fact',
        metricName: 'timeoutRatePct',
        observedValue: timeoutRatePct,
        baselineValue: null,
        unit: '%',
        observationWindow,
        sourceProvider: 'jmeter',
        correlationLevel: 'exact',
        summaryText: `Timeout rate reached ${timeoutRatePct}% (${timeoutCount} timeout responses).`,
      });
      findings.push({
        findingUid: 'reg-timeout-rate',
        findingType: 'regression',
        detectorName: 'errorRateAnomalyDetector',
        algorithmVersion: ALGORITHM_VERSION,
        category: 'Timeout Regression',
        severity: timeoutRatePct >= thresholds.timeoutRateCriticalPct ? FINDING_SEVERITIES.CRITICAL : FINDING_SEVERITIES.MAJOR,
        title: `Elevated timeout rate (${timeoutRatePct}%)`,
        description: `${timeoutCount} requests (${timeoutRatePct}%) resulted in timeouts during the test execution.`,
        metricName: 'timeoutRatePct',
        endpointName: null,
        baselineValue: null,
        observedValue: timeoutRatePct,
        absoluteDelta: timeoutRatePct,
        percentageDelta: null,
        thresholdValue: thresholds.timeoutRateWarningPct,
        unit: '%',
        observationWindow,
        evidenceRefs: [evidenceUid],
        dataCoverage: 'available',
        confidenceLevel: 'high',
        details: { timeoutCount, totalRequests: totalReq },
      });
    }
  }

  // 3. APM Error Rate corroboration
  const apmErr = telemetry?.summary?.metricSummaries?.['apm.error.rate'];
  if (apmErr && apmErr.availability === 'available' && toFinite(apmErr.max) !== null && Number(apmErr.max) >= 1.0) {
    registerEvidence({
      domain: 'apm',
      evidenceType: 'apm_error_rate',
      classification: 'observed_fact',
      metricName: 'apm.error.rate',
      observedValue: round(apmErr.max, 3),
      baselineValue: null,
      unit: '%',
      observationWindow,
      sourceProvider: telemetry.providerType || 'datadog',
      correlationLevel: telemetry.correlation?.level || 'approximate_time_window',
      summaryText: `APM reported peak service error rate of ${round(apmErr.max, 2)}% during the correlated run window.`,
    });
  }

  return findings;
}

module.exports = { detectErrorRateRegressions };
