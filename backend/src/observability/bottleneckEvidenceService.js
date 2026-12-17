/**
 * PEDP P5 — Deterministic Evidence-Based Bottleneck Indicator Engine
 *
 * Evaluates measured JMeter + APM + Infrastructure + Database + Node.js Runtime
 * telemetry without speculative LLM guesses.
 *
 * Strict epistemological rules:
 *   - NEVER claims `confirmed_bottleneck` from temporal correlation alone.
 *   - Distinguishes:
 *       1. `observed_fact`       — threshold exceeded on a single domain signal
 *       2. `correlation`         — two signals co-occurred in the same execution window
 *       3. `possible_bottleneck` — elevated resource/runtime pressure aligned with latency/errors
 *       4. `confirmed_bottleneck`— direct saturation + corroborating latency/wait/error evidence
 *                                  with strong/exact run correlation
 *   - Records metric, observedValue, observationWindow, threshold, runId,
 *     supportingTelemetry, and dataAvailability for every indicator.
 */

const {
  AVAILABILITY_STATES,
  CORRELATION_LEVELS,
  EVIDENCE_CLASSIFICATIONS,
} = require('./observabilityProvider');

const DEFAULT_INDICATOR_THRESHOLDS = Object.freeze({
  cpuHighPercent: 80,
  cpuCriticalPercent: 92,
  memoryHighPercent: 85,
  memoryGrowthPct: 20,
  dbPoolSaturationPercent: 85,
  dbQueryLatencyMs: 200,
  dbLockWaitCount: 5,
  dbDeadlockCount: 1,
  eventLoopLagMs: 100,
  eventLoopCriticalMs: 250,
  errorRatePercent: 1.0,
  latencyP95Ms: 1000,
  networkPacketErrorsPerSec: 1,
});

function hasDirectRunEvidence(correlation) {
  return (
    correlation?.level === CORRELATION_LEVELS.EXACT ||
    correlation?.level === CORRELATION_LEVELS.STRONG_MAPPING
  );
}

function getMetricStat(metricSummaries = {}, metricName, stat = 'max') {
  const s = metricSummaries[metricName];
  if (!s || s.availability !== AVAILABILITY_STATES.AVAILABLE) return null;
  if (stat === 'peak') return s.peak ?? s.max ?? null;
  return s[stat] ?? s.max ?? s.avg ?? null;
}

function computeSeriesGrowthPct(metrics = [], metricName) {
  const pts = metrics
    .filter((m) => m.metricName === metricName && m.value !== null && Number.isFinite(Number(m.value)))
    .sort((a, b) => new Date(a.timestampUtc).getTime() - new Date(b.timestampUtc).getTime());
  if (pts.length < 4) return null;
  const split = Math.max(1, Math.floor(pts.length * 0.25));
  const earlyAvg = pts.slice(0, split).reduce((s, p) => s + Number(p.value), 0) / split;
  const lateAvg = pts.slice(-split).reduce((s, p) => s + Number(p.value), 0) / split;
  if (earlyAvg <= 0) return null;
  return {
    earlyAvg: Number(earlyAvg.toFixed(2)),
    lateAvg: Number(lateAvg.toFixed(2)),
    growthPct: Number((((lateAvg - earlyAvg) / earlyAvg) * 100).toFixed(2)),
    sampleCount: pts.length,
  };
}

function analyzeBottleneckEvidence({
  runId,
  jmeterSummary = {},
  metricSummaries = {},
  telemetryMetrics = [],
  correlation = {},
  executionWindows = null,
  thresholds = {},
} = {}) {
  const th = { ...DEFAULT_INDICATOR_THRESHOLDS, ...thresholds };
  const window = executionWindows?.steadyState || executionWindows?.complete || null;
  const indicators = [];

  const jmeterP95 = Number.isFinite(Number(jmeterSummary?.p95ResponseTimeMs))
    ? Number(jmeterSummary.p95ResponseTimeMs)
    : null;
  const jmeterErrorRate = Number.isFinite(Number(jmeterSummary?.errorRatePct ?? jmeterSummary?.errorRate))
    ? Number(jmeterSummary.errorRatePct ?? jmeterSummary.errorRate)
    : null;
  const apmP95 = getMetricStat(metricSummaries, 'apm.latency.p95', 'peak');
  const apmErrRate = getMetricStat(metricSummaries, 'apm.error.rate', 'max');

  const latencyElevated =
    (jmeterP95 !== null && jmeterP95 >= th.latencyP95Ms) ||
    (apmP95 !== null && apmP95 >= th.latencyP95Ms);
  const errorsElevated =
    (jmeterErrorRate !== null && jmeterErrorRate >= th.errorRatePercent) ||
    (apmErrRate !== null && apmErrRate >= th.errorRatePercent);
  const strongCorr = hasDirectRunEvidence(correlation);

  // 1. High CPU Utilization during increased latency
  const cpuPeak =
    getMetricStat(metricSummaries, 'infra.cpu.utilization', 'max') ??
    getMetricStat(metricSummaries, 'infra.container.cpu', 'max') ??
    getMetricStat(metricSummaries, 'runtime.process.cpu', 'max');
  if (cpuPeak !== null && cpuPeak >= th.cpuHighPercent) {
    let classification = EVIDENCE_CLASSIFICATIONS.OBSERVED_FACT;
    if (latencyElevated && cpuPeak >= th.cpuCriticalPercent && strongCorr) {
      classification = EVIDENCE_CLASSIFICATIONS.CONFIRMED_BOTTLENECK;
    } else if (latencyElevated) {
      classification = strongCorr
        ? EVIDENCE_CLASSIFICATIONS.POSSIBLE_BOTTLENECK
        : EVIDENCE_CLASSIFICATIONS.CORRELATION;
    }
    indicators.push({
      id: 'high-cpu-utilization',
      title: 'High CPU Utilization During Load',
      classification,
      severity: cpuPeak >= th.cpuCriticalPercent ? 'critical' : 'warning',
      metric: 'infra.cpu.utilization',
      observedValue: cpuPeak,
      unit: 'percent',
      threshold: th.cpuHighPercent,
      observationWindow: window,
      runId,
      dataAvailability: AVAILABILITY_STATES.AVAILABLE,
      supportingTelemetry: {
        cpuPeakPercent: cpuPeak,
        jmeterP95Ms: jmeterP95,
        apmP95Ms: apmP95,
        correlationLevel: correlation?.level || CORRELATION_LEVELS.UNAVAILABLE,
      },
      explanation: latencyElevated
        ? `Peak CPU reached ${cpuPeak}% (>= ${th.cpuHighPercent}%) while p95 latency was elevated (${jmeterP95 ?? apmP95} ms).`
        : `Peak CPU reached ${cpuPeak}% (>= ${th.cpuHighPercent}%) without p95 latency breaching ${th.latencyP95Ms} ms.`,
    });
  }

  // 2. Database Connection Pool Saturation
  const dbPoolPeak = getMetricStat(metricSummaries, 'db.pool.utilization', 'max');
  const dbWaitPeak = getMetricStat(metricSummaries, 'db.pool.wait_time', 'max');
  const dbActivePeak = getMetricStat(metricSummaries, 'db.connections.active', 'max');
  if (dbPoolPeak !== null && dbPoolPeak >= th.dbPoolSaturationPercent) {
    const hasWaitEvidence = dbWaitPeak !== null && dbWaitPeak > 0;
    const classification =
      strongCorr && latencyElevated && hasWaitEvidence
        ? EVIDENCE_CLASSIFICATIONS.CONFIRMED_BOTTLENECK
        : latencyElevated || hasWaitEvidence
          ? EVIDENCE_CLASSIFICATIONS.POSSIBLE_BOTTLENECK
          : EVIDENCE_CLASSIFICATIONS.OBSERVED_FACT;
    indicators.push({
      id: 'db-connection-saturation',
      title: 'Target Database Connection Pool Saturation',
      classification,
      severity: dbPoolPeak >= 95 ? 'critical' : 'warning',
      metric: 'db.pool.utilization',
      observedValue: dbPoolPeak,
      unit: 'percent',
      threshold: th.dbPoolSaturationPercent,
      observationWindow: window,
      runId,
      dataAvailability: AVAILABILITY_STATES.AVAILABLE,
      supportingTelemetry: {
        dbPoolUtilizationPeakPct: dbPoolPeak,
        dbActiveConnectionsPeak: dbActivePeak,
        dbPoolWaitTimePeakMs: dbWaitPeak,
        jmeterP95Ms: jmeterP95,
        databaseRole: 'target_application_database',
      },
      explanation: `Target application database pool utilization peaked at ${dbPoolPeak}% (>= ${th.dbPoolSaturationPercent}%).`,
    });
  }

  // 3. Elevated Database Query Latency / Lock Waits / Deadlocks
  const dbQueryPeak = getMetricStat(metricSummaries, 'db.query.latency', 'max');
  const dbLockPeak = getMetricStat(metricSummaries, 'db.locks.waiting', 'max');
  const dbDeadlocks = getMetricStat(metricSummaries, 'db.deadlocks.count', 'sum') ?? getMetricStat(metricSummaries, 'db.deadlocks.count', 'max');
  if (dbQueryPeak !== null && dbQueryPeak >= th.dbQueryLatencyMs) {
    const lockCorroboration =
      (dbLockPeak !== null && dbLockPeak >= th.dbLockWaitCount) ||
      (dbDeadlocks !== null && dbDeadlocks >= th.dbDeadlockCount);
    const classification =
      strongCorr && latencyElevated && lockCorroboration
        ? EVIDENCE_CLASSIFICATIONS.CONFIRMED_BOTTLENECK
        : latencyElevated
          ? strongCorr
            ? EVIDENCE_CLASSIFICATIONS.POSSIBLE_BOTTLENECK
            : EVIDENCE_CLASSIFICATIONS.CORRELATION
          : EVIDENCE_CLASSIFICATIONS.OBSERVED_FACT;
    indicators.push({
      id: 'db-query-latency-elevation',
      title: 'Elevated Target Database Query Latency',
      classification,
      severity: lockCorroboration ? 'critical' : 'warning',
      metric: 'db.query.latency',
      observedValue: dbQueryPeak,
      unit: 'ms',
      threshold: th.dbQueryLatencyMs,
      observationWindow: window,
      runId,
      dataAvailability: AVAILABILITY_STATES.AVAILABLE,
      supportingTelemetry: {
        dbQueryLatencyPeakMs: dbQueryPeak,
        dbLockWaitsPeak: dbLockPeak,
        dbDeadlocksTotal: dbDeadlocks,
        jmeterP95Ms: jmeterP95,
        databaseRole: 'target_application_database',
      },
      explanation: `Target application DB query latency peaked at ${dbQueryPeak} ms (>= ${th.dbQueryLatencyMs} ms).`,
    });
  }

  // 4. Node.js Event-Loop Lag
  const elLagPeak = getMetricStat(metricSummaries, 'runtime.event_loop.lag', 'max');
  if (elLagPeak !== null && elLagPeak >= th.eventLoopLagMs) {
    const classification =
      strongCorr && latencyElevated && elLagPeak >= th.eventLoopCriticalMs
        ? EVIDENCE_CLASSIFICATIONS.CONFIRMED_BOTTLENECK
        : latencyElevated
          ? strongCorr
            ? EVIDENCE_CLASSIFICATIONS.POSSIBLE_BOTTLENECK
            : EVIDENCE_CLASSIFICATIONS.CORRELATION
          : EVIDENCE_CLASSIFICATIONS.OBSERVED_FACT;
    indicators.push({
      id: 'nodejs-event-loop-lag',
      title: 'Node.js Event Loop Saturation / Lag',
      classification,
      severity: elLagPeak >= th.eventLoopCriticalMs ? 'critical' : 'warning',
      metric: 'runtime.event_loop.lag',
      observedValue: elLagPeak,
      unit: 'ms',
      threshold: th.eventLoopLagMs,
      observationWindow: window,
      runId,
      dataAvailability: AVAILABILITY_STATES.AVAILABLE,
      supportingTelemetry: {
        eventLoopLagPeakMs: elLagPeak,
        gcDurationPeakMs: getMetricStat(metricSummaries, 'runtime.gc.duration', 'max'),
        heapUsedPeakMb: getMetricStat(metricSummaries, 'runtime.memory.heap_used', 'max'),
        jmeterP95Ms: jmeterP95,
      },
      explanation: `Node.js event-loop lag reached ${elLagPeak} ms (>= ${th.eventLoopLagMs} ms).`,
    });
  }

  // 5. Memory Growth Trend (Endurance / Leak Indicator)
  const heapGrowth =
    computeSeriesGrowthPct(telemetryMetrics, 'runtime.memory.heap_used') ||
    computeSeriesGrowthPct(telemetryMetrics, 'infra.memory.utilization');
  if (heapGrowth && heapGrowth.growthPct >= th.memoryGrowthPct) {
    indicators.push({
      id: 'memory-growth-trend',
      title: 'Sustained Memory Growth Across Execution Window',
      classification: strongCorr
        ? EVIDENCE_CLASSIFICATIONS.POSSIBLE_BOTTLENECK
        : EVIDENCE_CLASSIFICATIONS.OBSERVED_FACT,
      severity: heapGrowth.growthPct >= 40 ? 'critical' : 'warning',
      metric: metricSummaries['runtime.memory.heap_used']?.availability === 'available'
        ? 'runtime.memory.heap_used'
        : 'infra.memory.utilization',
      observedValue: heapGrowth.growthPct,
      unit: 'percent_growth',
      threshold: th.memoryGrowthPct,
      observationWindow: executionWindows?.complete || window,
      runId,
      dataAvailability: AVAILABILITY_STATES.AVAILABLE,
      supportingTelemetry: {
        earlyWindowAvg: heapGrowth.earlyAvg,
        lateWindowAvg: heapGrowth.lateAvg,
        growthPct: heapGrowth.growthPct,
        sampleCount: heapGrowth.sampleCount,
      },
      explanation: `Memory grew by ${heapGrowth.growthPct}% between early (${heapGrowth.earlyAvg}) and late (${heapGrowth.lateAvg}) execution intervals.`,
    });
  }

  // 6. Elevated Error Rate Under Sustained Load
  if (errorsElevated) {
    const observedErr = Math.max(jmeterErrorRate ?? 0, apmErrRate ?? 0);
    indicators.push({
      id: 'elevated-error-rate',
      title: 'Elevated Error Rate Under Load',
      classification:
        jmeterErrorRate !== null && apmErrRate !== null && strongCorr
          ? EVIDENCE_CLASSIFICATIONS.POSSIBLE_BOTTLENECK
          : EVIDENCE_CLASSIFICATIONS.OBSERVED_FACT,
      severity: observedErr >= 5 ? 'critical' : 'warning',
      metric: apmErrRate !== null ? 'apm.error.rate' : 'jmeter.error.rate',
      observedValue: Number(observedErr.toFixed(3)),
      unit: 'percent',
      threshold: th.errorRatePercent,
      observationWindow: window,
      runId,
      dataAvailability: AVAILABILITY_STATES.AVAILABLE,
      supportingTelemetry: {
        jmeterErrorRatePct: jmeterErrorRate,
        apmErrorRatePct: apmErrRate,
        apmErrorCount: getMetricStat(metricSummaries, 'apm.error.count', 'sum'),
      },
      explanation: `Observed error rate reached ${observedErr.toFixed(2)}% (>= ${th.errorRatePercent}% threshold).`,
    });
  }

  // 7. Network Saturation / Packet Errors
  const netErrPeak = getMetricStat(metricSummaries, 'infra.network.packet_errors', 'max');
  if (netErrPeak !== null && netErrPeak >= th.networkPacketErrorsPerSec) {
    indicators.push({
      id: 'network-packet-errors',
      title: 'Network Packet Errors / Saturation Indicator',
      classification: latencyElevated || errorsElevated
        ? EVIDENCE_CLASSIFICATIONS.CORRELATION
        : EVIDENCE_CLASSIFICATIONS.OBSERVED_FACT,
      severity: 'warning',
      metric: 'infra.network.packet_errors',
      observedValue: netErrPeak,
      unit: 'count/s',
      threshold: th.networkPacketErrorsPerSec,
      observationWindow: window,
      runId,
      dataAvailability: AVAILABILITY_STATES.AVAILABLE,
      supportingTelemetry: {
        networkPacketErrorsPeak: netErrPeak,
        networkIngressPeakKBs: getMetricStat(metricSummaries, 'infra.network.ingress', 'max'),
        networkEgressPeakKBs: getMetricStat(metricSummaries, 'infra.network.egress', 'max'),
      },
      explanation: `Network packet errors reached ${netErrPeak}/s (>= ${th.networkPacketErrorsPerSec}/s).`,
    });
  }

  return indicators;
}

module.exports = {
  DEFAULT_INDICATOR_THRESHOLDS,
  analyzeBottleneckEvidence,
};
