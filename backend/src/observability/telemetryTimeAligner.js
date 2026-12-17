/**
 * PEDP P5 — Shared-Timeline Telemetry Aligner
 *
 * Aligns JMeter JTL time-series buckets with normalized APM, Infrastructure,
 * Database, and Node.js Runtime telemetry onto a consistent UTC bucket timeline.
 *
 * Integrity rules:
 *   - Uses UTC timestamps exclusively.
 *   - Preserves `null` for missing telemetry buckets (NEVER renders unavailable metrics as 0).
 *   - For percentile metrics, takes the max observed percentile in the bucket (NEVER averages).
 */

const { CANONICAL_METRICS } = require('./observabilityProvider');
const { classifyTimestampPhase } = require('./runCorrelationService');

const ALIGNED_METRIC_MAP = Object.freeze({
  appThroughputRps: 'apm.request.throughput',
  appLatencyP95Ms: 'apm.latency.p95',
  appLatencyAvgMs: 'apm.latency.avg',
  appErrorRatePct: 'apm.error.rate',
  cpuUtilizationPct: 'infra.cpu.utilization',
  memoryUtilizationPct: 'infra.memory.utilization',
  dbActiveConnections: 'db.connections.active',
  dbPoolUtilizationPct: 'db.pool.utilization',
  dbQueryLatencyMs: 'db.query.latency',
  runtimeEventLoopLagMs: 'runtime.event_loop.lag',
  runtimeHeapUsedMb: 'runtime.memory.heap_used',
});

function pickBucketSizeSec(windowSec, requestedBucketSec = null) {
  if (Number.isFinite(Number(requestedBucketSec)) && Number(requestedBucketSec) >= 1) {
    return Math.min(300, Math.max(1, Math.round(Number(requestedBucketSec))));
  }
  if (windowSec <= 120) return 5;
  if (windowSec <= 600) return 10;
  if (windowSec <= 3600) return 30;
  return 60;
}

function alignRunTimeline({
  jtlTimeSeries = [],
  telemetryMetrics = [],
  executionWindows = null,
  bucketSizeSec = null,
} = {}) {
  const allTimestampsMs = [];

  for (const pt of jtlTimeSeries || []) {
    const t = pt.timestampMs ?? (pt.timestamp ? new Date(pt.timestamp).getTime() : null);
    if (Number.isFinite(t)) allTimestampsMs.push(t);
  }
  for (const m of telemetryMetrics || []) {
    const t = m?.timestampUtc ? new Date(m.timestampUtc).getTime() : null;
    if (Number.isFinite(t)) allTimestampsMs.push(t);
  }
  if (executionWindows?.complete?.startUtc) {
    allTimestampsMs.push(new Date(executionWindows.complete.startUtc).getTime());
    allTimestampsMs.push(new Date(executionWindows.complete.endUtc).getTime());
  }

  if (allTimestampsMs.length === 0) {
    return {
      bucketSizeSec: 10,
      startUtc: null,
      endUtc: null,
      buckets: [],
    };
  }

  const minMs = Math.min(...allTimestampsMs);
  const maxMs = Math.max(...allTimestampsMs);
  const spanSec = Math.max(1, (maxMs - minMs) / 1000);
  const stepSec = pickBucketSizeSec(spanSec, bucketSizeSec);
  const stepMs = stepSec * 1000;

  const alignedStartMs = Math.floor(minMs / stepMs) * stepMs;
  const alignedEndMs = Math.ceil(maxMs / stepMs) * stepMs;
  const bucketCount = Math.min(720, Math.max(1, Math.ceil((alignedEndMs - alignedStartMs) / stepMs) + 1));

  const buckets = new Map();
  for (let i = 0; i < bucketCount; i++) {
    const bMs = alignedStartMs + i * stepMs;
    const iso = new Date(bMs).toISOString();
    buckets.set(bMs, {
      timestampUtc: iso,
      offsetSec: Math.round((bMs - alignedStartMs) / 1000),
      phase: classifyTimestampPhase(iso, executionWindows),
      _jmeterRps: [],
      _jmeterP95: [],
      _jmeterErr: [],
      _jmeterVus: [],
      _telemetry: {},
    });
  }

  const findBucket = (tsMs) => {
    const key = Math.floor((tsMs - alignedStartMs) / stepMs) * stepMs + alignedStartMs;
    return buckets.get(key) || null;
  };

  for (const pt of jtlTimeSeries || []) {
    const tsMs = pt.timestampMs ?? (pt.timestamp ? new Date(pt.timestamp).getTime() : null);
    if (!Number.isFinite(tsMs)) continue;
    const b = findBucket(tsMs);
    if (!b) continue;
    if (Number.isFinite(Number(pt.throughputRps))) b._jmeterRps.push(Number(pt.throughputRps));
    if (Number.isFinite(Number(pt.p95ResponseTimeMs))) b._jmeterP95.push(Number(pt.p95ResponseTimeMs));
    if (Number.isFinite(Number(pt.errorRatePct))) b._jmeterErr.push(Number(pt.errorRatePct));
    if (Number.isFinite(Number(pt.activeThreads))) b._jmeterVus.push(Number(pt.activeThreads));
  }

  const canonicalToField = new Map(Object.entries(ALIGNED_METRIC_MAP).map(([field, metric]) => [metric, field]));
  for (const m of telemetryMetrics || []) {
    const field = canonicalToField.get(m.metricName);
    if (!field || m.value === null || m.value === undefined || !Number.isFinite(Number(m.value))) continue;
    const tsMs = new Date(m.timestampUtc).getTime();
    if (!Number.isFinite(tsMs)) continue;
    const b = findBucket(tsMs);
    if (!b) continue;
    if (!b._telemetry[field]) b._telemetry[field] = [];
    b._telemetry[field].push(Number(m.value));
  }

  const reduceValues = (arr, isPercentile = false) => {
    if (!arr || arr.length === 0) return null;
    if (isPercentile) return Number(Math.max(...arr).toFixed(3));
    return Number((arr.reduce((a, v) => a + v, 0) / arr.length).toFixed(3));
  };

  const timeline = [];
  for (const b of buckets.values()) {
    const point = {
      timestampUtc: b.timestampUtc,
      offsetSec: b.offsetSec,
      phase: b.phase,
      jmeterThroughputRps: reduceValues(b._jmeterRps, false),
      jmeterP95LatencyMs: reduceValues(b._jmeterP95, true),
      jmeterErrorRatePct: reduceValues(b._jmeterErr, false),
      jmeterActiveVus: reduceValues(b._jmeterVus, true),
    };
    for (const [field, canonicalMetric] of Object.entries(ALIGNED_METRIC_MAP)) {
      const isPct = Boolean(CANONICAL_METRICS[canonicalMetric]?.isPercentile);
      point[field] = reduceValues(b._telemetry[field], isPct);
    }
    timeline.push(point);
  }

  return {
    bucketSizeSec: stepSec,
    startUtc: new Date(alignedStartMs).toISOString(),
    endUtc: new Date(alignedStartMs + (bucketCount - 1) * stepMs).toISOString(),
    buckets: timeline,
  };
}

module.exports = {
  ALIGNED_METRIC_MAP,
  alignRunTimeline,
};
