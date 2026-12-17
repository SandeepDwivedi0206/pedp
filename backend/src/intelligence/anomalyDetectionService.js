/**
 * PEDP P6 — Deterministic Statistical Anomaly Detection Service
 *
 * Implements reproducible time-series anomaly detectors:
 *   - Robust Median/MAD outlier detection (latency spikes, error bursts)
 *   - Moving-average + rolling standard deviation band deviations
 *   - Split-window change-point detection (when regression began)
 *   - Throughput instability (coefficient of variation)
 *   - Resource saturation patterns
 */

const { ALGORITHM_VERSION, FINDING_SEVERITIES, STATISTICAL_FLOORS } = require('./intelligencePolicy');
const {
  detectMadOutliers,
  detectMovingAverageDeviations,
  detectChangePoint,
  computeCoefficientOfVariation,
  toFinite,
  round,
} = require('./statisticalAnalysisService');

function resolveBucketTimestamp(pt, idx) {
  return pt?.timestampUtc || pt?.timestamp || pt?.bucket || (pt?.offsetSec !== undefined ? `+${pt.offsetSec}s` : `bucket-${idx}`);
}

function detectAnomalies({ run, telemetry = null, observationWindow, registerEvidence } = {}) {
  const findings = [];
  const metadata = {
    algorithmVersion: ALGORITHM_VERSION,
    algorithmsExecuted: [],
    changePoints: [],
    throughputInstability: null,
    limitations: [],
  };

  const series = Array.isArray(run?.timeSeries) ? run.timeSeries : [];
  if (series.length < STATISTICAL_FLOORS.minBucketsForAnomaly) {
    metadata.limitations.push(
      `Run time-series has only ${series.length} bucket(s) (minimum ${STATISTICAL_FLOORS.minBucketsForAnomaly} required for statistical anomaly detection).`
    );
    return { findings, metadata };
  }

  // 1. Latency Spikes (MAD Modified Z-Score on P95)
  const p95Values = series.map((pt) => toFinite(pt?.p95ResponseTimeMs ?? pt?.avgResponseTimeMs));
  const madLatency = detectMadOutliers(p95Values, { direction: 'high' });
  metadata.algorithmsExecuted.push({
    name: 'latency_mad_outliers',
    algorithm: madLatency.algorithm,
    evaluated: madLatency.evaluated,
    outlierCount: madLatency.outliers.length,
  });

  if (madLatency.evaluated && madLatency.outliers.length > 0) {
    const peakOutlier = madLatency.outliers.reduce((a, b) => (b.value > a.value ? b : a));
    const bucketLabel = resolveBucketTimestamp(series[peakOutlier.index], peakOutlier.index);
    const evidenceUid = registerEvidence({
      domain: 'jmeter',
      evidenceType: 'latency_spike_anomaly',
      classification: 'observed_fact',
      metricName: 'p95ResponseTimeMs',
      observedValue: peakOutlier.value,
      baselineValue: madLatency.median,
      unit: 'ms',
      observationWindow: { ...observationWindow, peakBucket: bucketLabel },
      sourceProvider: 'jmeter',
      correlationLevel: 'exact',
      summaryText: `Detected ${madLatency.outliers.length} P95 latency spike bucket(s) via MAD outlier test (median=${madLatency.median} ms, peak=${peakOutlier.value} ms at ${bucketLabel}, modified Z=${peakOutlier.modifiedZ}).`,
      details: { algorithm: madLatency.algorithm, outliers: madLatency.outliers.slice(0, 10) },
    });

    findings.push({
      findingUid: 'anom-latency-spikes-mad',
      findingType: 'anomaly',
      detectorName: 'anomalyDetectionService',
      algorithmVersion: ALGORITHM_VERSION,
      category: 'Statistical Anomaly — Latency Spikes',
      severity: peakOutlier.modifiedZ >= 6 ? FINDING_SEVERITIES.MAJOR : FINDING_SEVERITIES.WARNING,
      title: `${madLatency.outliers.length} statistically anomalous latency spike(s) detected`,
      description: `Robust MAD outlier detection flagged ${madLatency.outliers.length} bucket(s) above median P95 (${madLatency.median} ms); peak ${peakOutlier.value} ms at ${bucketLabel} (modified Z=${peakOutlier.modifiedZ}).`,
      metricName: 'p95ResponseTimeMs',
      endpointName: null,
      baselineValue: madLatency.median,
      observedValue: peakOutlier.value,
      absoluteDelta: round(peakOutlier.value - madLatency.median, 2),
      percentageDelta: madLatency.median > 0 ? round(((peakOutlier.value - madLatency.median) / madLatency.median) * 100, 2) : null,
      thresholdValue: STATISTICAL_FLOORS.madOutlierThreshold,
      unit: 'ms',
      observationWindow: { ...observationWindow, firstAnomalyAt: resolveBucketTimestamp(series[madLatency.outliers[0].index], madLatency.outliers[0].index) },
      evidenceRefs: [evidenceUid],
      dataCoverage: 'available',
      confidenceLevel: madLatency.outliers.length >= 2 ? 'high' : 'medium',
      details: { algorithm: madLatency.algorithm, median: madLatency.median, mad: madLatency.mad, outliers: madLatency.outliers.slice(0, 10) },
    });
  }

  // 2. Latency Change-Point Detection (When did degradation begin?)
  const cpLatency = detectChangePoint(p95Values, { minSegmentSize: 2, minRelativeShiftPct: 30, minEffectZ: 1.8 });
  metadata.algorithmsExecuted.push({
    name: 'latency_changepoint',
    algorithm: cpLatency.algorithm,
    evaluated: cpLatency.evaluated,
    detected: cpLatency.detected,
  });

  if (cpLatency.detected && cpLatency.changePoint && cpLatency.changePoint.direction === 'increase') {
    const cp = cpLatency.changePoint;
    const beganAt = resolveBucketTimestamp(series[cp.originalIndex], cp.originalIndex);
    metadata.changePoints.push({ metric: 'p95ResponseTimeMs', beganAt, ...cp });

    const evidenceUid = registerEvidence({
      domain: 'jmeter',
      evidenceType: 'latency_changepoint',
      classification: 'observed_fact',
      metricName: 'p95ResponseTimeMs',
      observedValue: cp.afterMean,
      baselineValue: cp.beforeMean,
      unit: 'ms',
      observationWindow: { ...observationWindow, beganAt },
      sourceProvider: 'jmeter',
      correlationLevel: 'exact',
      summaryText: `Latency regime shift detected at ${beganAt}: mean P95 rose from ${cp.beforeMean} ms to ${cp.afterMean} ms (+${cp.relativeShiftPct}%, effect Z=${cp.effectZ}).`,
      details: { algorithm: cpLatency.algorithm, beganAt, ...cp },
    });

    findings.push({
      findingUid: 'anom-latency-changepoint',
      findingType: 'anomaly',
      detectorName: 'anomalyDetectionService',
      algorithmVersion: ALGORITHM_VERSION,
      category: 'Change-Point Detection',
      severity: (cp.relativeShiftPct ?? 0) >= 60 ? FINDING_SEVERITIES.MAJOR : FINDING_SEVERITIES.WARNING,
      title: `Latency degradation regime shift began at ${beganAt}`,
      description: `Split-window change-point analysis detected a sustained upward latency shift starting at ${beganAt} (before mean ${cp.beforeMean} ms -> after mean ${cp.afterMean} ms, +${cp.relativeShiftPct}%).`,
      metricName: 'p95ResponseTimeMs',
      endpointName: null,
      baselineValue: cp.beforeMean,
      observedValue: cp.afterMean,
      absoluteDelta: cp.absoluteShift,
      percentageDelta: cp.relativeShiftPct,
      thresholdValue: 30,
      unit: 'ms',
      observationWindow: { ...observationWindow, beganAt },
      evidenceRefs: [evidenceUid],
      dataCoverage: 'available',
      confidenceLevel: cp.effectZ >= 2.5 ? 'high' : 'medium',
      details: { algorithm: cpLatency.algorithm, beganAt, ...cp },
    });
  }

  // 3. Error Burst Detection (Moving Average + Rolling StdDev + Absolute Burst)
  const errValues = series.map((pt) => toFinite(pt?.errorRatePct));
  const maErrors = detectMovingAverageDeviations(errValues, { windowSize: 3, sigmaThreshold: 2.5 });
  const madErrors = detectMadOutliers(errValues, { direction: 'high' });
  const maxErr = Math.max(...errValues.filter((v) => v !== null), 0);
  const burstBuckets = maErrors.deviations.filter((d) => d.direction === 'spike' && d.value >= 1.0);
  metadata.algorithmsExecuted.push({
    name: 'error_burst_rolling_ma',
    algorithm: maErrors.algorithm,
    evaluated: maErrors.evaluated,
    burstCount: burstBuckets.length,
  });

  if ((burstBuckets.length > 0 || madErrors.outliers.some((o) => o.value >= 2.0)) && maxErr >= 1.0) {
    const firstIdx = burstBuckets[0]?.index ?? madErrors.outliers[0]?.index ?? 0;
    const beganAt = resolveBucketTimestamp(series[firstIdx], firstIdx);
    const evidenceUid = registerEvidence({
      domain: 'jmeter',
      evidenceType: 'error_burst_anomaly',
      classification: 'observed_fact',
      metricName: 'errorRatePct',
      observedValue: round(maxErr, 2),
      baselineValue: madErrors.median,
      unit: '%',
      observationWindow: { ...observationWindow, beganAt },
      sourceProvider: 'jmeter',
      correlationLevel: 'exact',
      summaryText: `Error burst detected starting at ${beganAt}: peak bucket error rate reached ${round(maxErr, 2)}% (median=${madErrors.median ?? 0}%).`,
      details: { burstBuckets: burstBuckets.slice(0, 10), madOutliers: madErrors.outliers.slice(0, 10) },
    });

    findings.push({
      findingUid: 'anom-error-burst',
      findingType: 'anomaly',
      detectorName: 'anomalyDetectionService',
      algorithmVersion: ALGORITHM_VERSION,
      category: 'Statistical Anomaly — Error Bursts',
      severity: maxErr >= 5 ? FINDING_SEVERITIES.CRITICAL : FINDING_SEVERITIES.MAJOR,
      title: `Error burst anomaly starting at ${beganAt} (peak ${round(maxErr, 2)}%)`,
      description: `Time-series burst detection identified a sudden error-rate spike up to ${round(maxErr, 2)}% starting at ${beganAt}.`,
      metricName: 'errorRatePct',
      endpointName: null,
      baselineValue: madErrors.median,
      observedValue: round(maxErr, 2),
      absoluteDelta: round(maxErr - (madErrors.median ?? 0), 2),
      percentageDelta: null,
      thresholdValue: 2.5,
      unit: '%',
      observationWindow: { ...observationWindow, beganAt },
      evidenceRefs: [evidenceUid],
      dataCoverage: 'available',
      confidenceLevel: 'high',
      details: { beganAt, burstBuckets: burstBuckets.slice(0, 10) },
    });
  }

  // 4. Throughput Instability (Coefficient of Variation during non-ramp steady buckets)
  const rpsValues = series.map((pt) => toFinite(pt?.throughputRps));
  const cv = computeCoefficientOfVariation(rpsValues);
  metadata.throughputInstability = { coefficientOfVariation: cv, sampleCount: rpsValues.filter((v) => v !== null).length };
  if (cv !== null && cv >= 0.35) {
    const evidenceUid = registerEvidence({
      domain: 'jmeter',
      evidenceType: 'throughput_instability',
      classification: 'observed_fact',
      metricName: 'throughputRps',
      observedValue: cv,
      baselineValue: 0.2,
      unit: 'cv',
      observationWindow,
      sourceProvider: 'jmeter',
      correlationLevel: 'exact',
      summaryText: `Throughput exhibited high volatility across buckets (coefficient of variation CV=${cv}).`,
    });
    findings.push({
      findingUid: 'anom-throughput-instability',
      findingType: 'anomaly',
      detectorName: 'anomalyDetectionService',
      algorithmVersion: ALGORITHM_VERSION,
      category: 'Statistical Anomaly — Throughput Stability',
      severity: cv >= 0.55 ? FINDING_SEVERITIES.MAJOR : FINDING_SEVERITIES.WARNING,
      title: `Throughput instability detected (CV=${cv})`,
      description: `Request throughput fluctuated significantly across time-series buckets (CV=${cv} >= 0.35), suggesting queueing stalls, GC pauses, or upstream throttling.`,
      metricName: 'throughputRps',
      endpointName: null,
      baselineValue: 0.2,
      observedValue: cv,
      absoluteDelta: round(cv - 0.2, 3),
      percentageDelta: null,
      thresholdValue: 0.35,
      unit: 'cv',
      observationWindow,
      evidenceRefs: [evidenceUid],
      dataCoverage: 'available',
      confidenceLevel: series.length >= 8 ? 'high' : 'medium',
      details: { coefficientOfVariation: cv, bucketCount: series.length },
    });
  }

  // 5. Telemetry Resource Saturation Change-Point (e.g., CPU or DB Latency jump)
  if (Array.isArray(telemetry?.metrics) && telemetry.metrics.length > 0) {
    for (const metricKey of ['db.query.latency', 'infra.cpu.utilization', 'runtime.event_loop.lag']) {
      const pts = telemetry.metrics
        .filter((m) => m.metricName === metricKey && toFinite(m.value) !== null)
        .sort((a, b) => new Date(a.timestampUtc).getTime() - new Date(b.timestampUtc).getTime());
      if (pts.length < STATISTICAL_FLOORS.minBucketsForChangePoint) continue;
      const cpTel = detectChangePoint(pts.map((p) => Number(p.value)), { minSegmentSize: 2, minRelativeShiftPct: 35, minEffectZ: 2.0 });
      if (cpTel.detected && cpTel.changePoint && cpTel.changePoint.direction === 'increase') {
        const beganAt = pts[cpTel.changePoint.originalIndex]?.timestampUtc || null;
        metadata.changePoints.push({ metric: metricKey, beganAt, ...cpTel.changePoint });
      }
    }
  }

  return { findings, metadata };
}

module.exports = { detectAnomalies };
