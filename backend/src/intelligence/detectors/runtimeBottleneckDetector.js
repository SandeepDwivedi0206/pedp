/**
 * PEDP P6 — Node.js Runtime Bottleneck Detector
 * Evaluates event-loop lag, garbage collection activity, and process CPU saturation.
 */

const { ALGORITHM_VERSION, FINDING_SEVERITIES } = require('../intelligencePolicy');
const { toFinite, round } = require('../statisticalAnalysisService');

function readAvail(telemetry, metricName, stat = 'max') {
  const m = telemetry?.summary?.metricSummaries?.[metricName];
  if (!m || m.availability !== 'available') return null;
  return toFinite(m[stat] ?? m.peak ?? m.max ?? m.avg);
}

function detectRuntimeBottlenecks({ telemetry, baselineComparison, thresholds, observationWindow, registerEvidence }) {
  const findings = [];
  if (!telemetry?.summary?.metricSummaries) return findings;

  const provider = telemetry.providerType || 'datadog';
  const corrLevel = telemetry.correlation?.level || 'approximate_time_window';
  const conf = corrLevel === 'exact' || corrLevel === 'strong_mapping' ? 'high' : 'medium';

  // 1. Node.js Event-Loop Lag
  const elLag = readAvail(telemetry, 'runtime.event_loop.lag', 'max');
  if (elLag !== null && elLag >= thresholds.eventLoopLagWarningMs) {
    const baseLag = baselineComparison?.metricDeltas?.['runtime.event_loop.lag']?.baselineValue ?? null;
    const severity = elLag >= thresholds.eventLoopLagCriticalMs ? FINDING_SEVERITIES.CRITICAL : FINDING_SEVERITIES.MAJOR;
    const evidenceUid = registerEvidence({
      domain: 'runtime',
      evidenceType: 'event_loop_lag',
      classification: 'observed_fact',
      metricName: 'runtime.event_loop.lag',
      observedValue: round(elLag, 2),
      baselineValue: baseLag,
      unit: 'ms',
      observationWindow,
      sourceProvider: provider,
      correlationLevel: corrLevel,
      summaryText: `Node.js event-loop lag peaked at ${round(elLag, 2)} ms (threshold ${thresholds.eventLoopLagWarningMs} ms).`,
    });
    findings.push({
      findingUid: 'reg-runtime-event-loop-lag',
      findingType: 'regression',
      detectorName: 'runtimeBottleneckDetector',
      algorithmVersion: ALGORITHM_VERSION,
      category: 'Runtime — Node.js Event Loop',
      severity,
      title: `Node.js event-loop lag elevated (${round(elLag, 1)} ms peak)`,
      description: `Event-loop delay peaked at ${round(elLag, 2)} ms, blocking request scheduling and inflating tail latencies.`,
      metricName: 'runtime.event_loop.lag',
      endpointName: null,
      baselineValue: baseLag,
      observedValue: round(elLag, 2),
      absoluteDelta: baseLag !== null ? round(elLag - baseLag, 2) : round(elLag - thresholds.eventLoopLagWarningMs, 2),
      percentageDelta: baseLag && baseLag > 0 ? round(((elLag - baseLag) / baseLag) * 100, 2) : null,
      thresholdValue: thresholds.eventLoopLagWarningMs,
      unit: 'ms',
      observationWindow,
      evidenceRefs: [evidenceUid],
      dataCoverage: 'available',
      confidenceLevel: conf,
      details: { correlationLevel: corrLevel },
    });
  }

  // 2. Garbage Collection Pause Duration
  const gcDuration = readAvail(telemetry, 'runtime.gc.duration', 'max');
  const gcFreq = readAvail(telemetry, 'runtime.gc.frequency', 'max');
  if (gcDuration !== null && gcDuration >= thresholds.gcDurationWarningMs) {
    const severity = gcDuration >= thresholds.gcDurationCriticalMs ? FINDING_SEVERITIES.CRITICAL : FINDING_SEVERITIES.WARNING;
    const evidenceUid = registerEvidence({
      domain: 'runtime',
      evidenceType: 'gc_activity_elevated',
      classification: 'observed_fact',
      metricName: 'runtime.gc.duration',
      observedValue: round(gcDuration, 2),
      baselineValue: null,
      unit: 'ms',
      observationWindow,
      sourceProvider: provider,
      correlationLevel: corrLevel,
      summaryText: `V8 GC pause duration peaked at ${round(gcDuration, 2)} ms${gcFreq !== null ? ` (frequency ${round(gcFreq, 2)}/s)` : ''}.`,
      details: { gcFrequency: gcFreq },
    });
    findings.push({
      findingUid: 'reg-runtime-gc-duration',
      findingType: 'regression',
      detectorName: 'runtimeBottleneckDetector',
      algorithmVersion: ALGORITHM_VERSION,
      category: 'Runtime — Garbage Collection',
      severity,
      title: `Increased garbage collection pause duration (${round(gcDuration, 1)} ms peak)`,
      description: `Garbage collection pauses reached ${round(gcDuration, 2)} ms (>= ${thresholds.gcDurationWarningMs} ms warning threshold).`,
      metricName: 'runtime.gc.duration',
      endpointName: null,
      baselineValue: null,
      observedValue: round(gcDuration, 2),
      absoluteDelta: round(gcDuration - thresholds.gcDurationWarningMs, 2),
      percentageDelta: null,
      thresholdValue: thresholds.gcDurationWarningMs,
      unit: 'ms',
      observationWindow,
      evidenceRefs: [evidenceUid],
      dataCoverage: 'available',
      confidenceLevel: conf,
      details: { gcFrequency: gcFreq },
    });
  }

  return findings;
}

module.exports = { detectRuntimeBottlenecks };
