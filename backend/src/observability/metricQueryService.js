/**
 * PEDP P5 — Metric Query, Historical Snapshot Retrieval & Run-Comparison Service
 *
 * Strict historical isolation:
 *   - Historical runs ALWAYS return their persisted immutable `perf_telemetry_snapshots`
 *     and `perf_telemetry_metrics`, NEVER current live infrastructure telemetry!
 *   - Never coerces missing/unavailable metrics to 0.
 *   - Computes Baseline vs. Current execution deltas across JMeter + APM + Infra + DB + Runtime.
 */

const { AVAILABILITY_STATES, CANONICAL_METRICS } = require('./observabilityProvider');
const { getObservabilityConfig } = require('./observabilityConfig');
const { validateTimeWindow } = require('./telemetryValidator');
const { alignRunTimeline } = require('./telemetryTimeAligner');
const { summarizeMetricSeries } = require('./telemetryNormalizer');
const repository = require('./observabilityRepository');

function deltaObj(baselineVal, currentVal) {
  if (
    baselineVal === null ||
    baselineVal === undefined ||
    currentVal === null ||
    currentVal === undefined ||
    !Number.isFinite(Number(baselineVal)) ||
    !Number.isFinite(Number(currentVal))
  ) {
    return { baseline: baselineVal ?? null, current: currentVal ?? null, delta: null, deltaPercent: null };
  }
  const b = Number(baselineVal);
  const c = Number(currentVal);
  const delta = Number((c - b).toFixed(3));
  const deltaPercent = b !== 0 ? Number((((c - b) / Math.abs(b)) * 100).toFixed(2)) : null;
  return { baseline: b, current: c, delta, deltaPercent };
}

function buildRunExecutiveOverview(runDetail = {}, snapshot = null) {
  const jmeterSummary = runDetail?.summary || {};
  const metricSummaries = snapshot?.summary?.metrics || {};
  const pick = (name, stat = 'avg') => {
    const s = metricSummaries[name];
    if (!s || s.availability !== AVAILABILITY_STATES.AVAILABLE) return null;
    if (s.isPercentile) return s.peak ?? s.max ?? null;
    return s[stat] ?? s.avg ?? s.max ?? null;
  };

  return {
    runId: runDetail?.runId || snapshot?.runId || null,
    applicationId: runDetail?.applicationId || runDetail?.appId || snapshot?.applicationId || null,
    environmentId: runDetail?.environmentId || snapshot?.environmentId || null,
    workload: runDetail?.workloadId || runDetail?.scenario || null,
    workloadVersion: runDetail?.workloadVersion || null,
    status: runDetail?.status || null,
    durationSec: runDetail?.durationSec ?? runDetail?.config?.durationSec ?? null,
    totalRequests: jmeterSummary.totalRequests ?? null,
    achievedThroughputRps: jmeterSummary.throughputRps ?? jmeterSummary.throughput ?? null,
    errorRatePct: jmeterSummary.errorRatePct ?? jmeterSummary.errorRate ?? null,
    jmeterP95Ms: jmeterSummary.p95ResponseTimeMs ?? null,
    appThroughputRps: pick('apm.request.throughput', 'avg'),
    appP95LatencyMs: pick('apm.latency.p95', 'peak'),
    appErrorRatePct: pick('apm.error.rate', 'avg'),
    appCpuUtilizationPct: pick('infra.cpu.utilization', 'max') ?? pick('infra.container.cpu', 'max'),
    appMemoryUtilizationPct: pick('infra.memory.utilization', 'max'),
    dbPoolUtilizationPct: pick('db.pool.utilization', 'max'),
    dbActiveConnections: pick('db.connections.active', 'max'),
    dbQueryLatencyMs: pick('db.query.latency', 'max'),
    runtimeEventLoopLagMs: pick('runtime.event_loop.lag', 'max'),
    runtimeHeapUsedMb: pick('runtime.memory.heap_used', 'max'),
    telemetryCoveragePct: snapshot?.coverage?.overallPercent ?? 0,
    correlationLevel: snapshot?.correlation?.level || 'unavailable',
    correlationConfidence: snapshot?.correlation?.confidence ?? 0,
  };
}

async function getRunMetrics({
  runId,
  runDetail = null,
  providerId = null,
  domain = null,
  metricName = null,
  bucketSizeSec = null,
  limit = 1000,
  offset = 0,
  pool = null,
}) {
  const cfg = getObservabilityConfig();
  const safeLimit = Math.min(cfg.maxRecordsPerRequest, Math.max(1, Number.parseInt(limit, 10) || 1000));
  const safeOffset = Math.max(0, Number.parseInt(offset, 10) || 0);

  const snapshot = await repository.getLatestSnapshotForRun(runId, { providerId, pool });
  const jtlSeries = runDetail?.timeSeries || [];

  if (!snapshot) {
    const timeline = alignRunTimeline({
      jtlTimeSeries: jtlSeries,
      telemetryMetrics: [],
      executionWindows: null,
      bucketSizeSec,
    });
    return {
      runId,
      availability: AVAILABILITY_STATES.UNAVAILABLE,
      snapshot: null,
      correlation: {
        runId,
        level: 'unavailable',
        confidence: 0,
        method: 'no_snapshot',
        causationDisclaimer: 'No observability snapshot has been collected for this run yet.',
      },
      executionWindows: null,
      timeline,
      pagination: { total: 0, limit: safeLimit, offset: safeOffset },
      metrics: [],
      domainSeries: { apm: [], infrastructure: [], database: [], runtime: [] },
    };
  }

  const metricPage = await repository.getMetricsForSnapshot(snapshot.id, {
    domain,
    metricName,
    limit: safeLimit,
    offset: safeOffset,
    pool,
  });

  const timeline = alignRunTimeline({
    jtlTimeSeries: jtlSeries,
    telemetryMetrics: metricPage.metrics,
    executionWindows: snapshot.executionWindows,
    bucketSizeSec,
  });

  const domainSeries = { apm: [], infrastructure: [], database: [], runtime: [] };
  for (const m of metricPage.metrics) {
    if (domainSeries[m.domain]) {
      domainSeries[m.domain].push(m);
    }
  }

  return {
    runId,
    availability:
      metricPage.metrics.some((m) => m.value !== null)
        ? snapshot.coverage?.availableDomains === snapshot.coverage?.totalDomains
          ? AVAILABILITY_STATES.AVAILABLE
          : AVAILABILITY_STATES.PARTIAL
        : AVAILABILITY_STATES.UNAVAILABLE,
    snapshot: {
      snapshotUid: snapshot.snapshotUid,
      providerId: snapshot.providerId,
      providerKey: snapshot.providerKey,
      providerType: snapshot.providerType,
      windowStart: snapshot.windowStart,
      windowEnd: snapshot.windowEnd,
      createdAt: snapshot.createdAt,
    },
    correlation: snapshot.correlation,
    executionWindows: snapshot.executionWindows,
    coverage: snapshot.coverage,
    timeline,
    pagination: { total: metricPage.total, limit: safeLimit, offset: safeOffset },
    metrics: metricPage.metrics,
    domainSeries,
  };
}

async function getRunSummary({
  runId,
  runDetail = null,
  baselineRunId = null,
  baselineRunDetail = null,
  providerId = null,
  pool = null,
}) {
  const snapshot = await repository.getLatestSnapshotForRun(runId, { providerId, pool });
  const executive = buildRunExecutiveOverview(runDetail, snapshot);

  let comparison = null;
  if (baselineRunId) {
    const baselineSnapshot = await repository.getLatestSnapshotForRun(baselineRunId, { providerId, pool });
    const baselineExec = buildRunExecutiveOverview(baselineRunDetail || { runId: baselineRunId }, baselineSnapshot);
    comparison = {
      baselineRunId,
      currentRunId: runId,
      baselineHasSnapshot: Boolean(baselineSnapshot),
      currentHasSnapshot: Boolean(snapshot),
      deltas: {
        achievedThroughputRps: deltaObj(baselineExec.achievedThroughputRps, executive.achievedThroughputRps),
        jmeterP95Ms: deltaObj(baselineExec.jmeterP95Ms, executive.jmeterP95Ms),
        errorRatePct: deltaObj(baselineExec.errorRatePct, executive.errorRatePct),
        appP95LatencyMs: deltaObj(baselineExec.appP95LatencyMs, executive.appP95LatencyMs),
        appCpuUtilizationPct: deltaObj(baselineExec.appCpuUtilizationPct, executive.appCpuUtilizationPct),
        appMemoryUtilizationPct: deltaObj(baselineExec.appMemoryUtilizationPct, executive.appMemoryUtilizationPct),
        dbPoolUtilizationPct: deltaObj(baselineExec.dbPoolUtilizationPct, executive.dbPoolUtilizationPct),
        dbQueryLatencyMs: deltaObj(baselineExec.dbQueryLatencyMs, executive.dbQueryLatencyMs),
        runtimeEventLoopLagMs: deltaObj(baselineExec.runtimeEventLoopLagMs, executive.runtimeEventLoopLagMs),
      },
    };
  }

  return {
    runId,
    availability: snapshot
      ? snapshot.coverage?.overallPercent > 0
        ? AVAILABILITY_STATES.AVAILABLE
        : AVAILABILITY_STATES.PARTIAL
      : AVAILABILITY_STATES.UNAVAILABLE,
    executive,
    snapshot: snapshot
      ? {
          snapshotUid: snapshot.snapshotUid,
          providerKey: snapshot.providerKey,
          providerType: snapshot.providerType,
          windowStart: snapshot.windowStart,
          windowEnd: snapshot.windowEnd,
          createdAt: snapshot.createdAt,
        }
      : null,
    executionWindows: snapshot?.executionWindows || null,
    correlation: snapshot?.correlation || {
      runId,
      level: 'unavailable',
      confidence: 0,
      method: 'no_snapshot',
    },
    coverage: snapshot?.coverage || { overallPercent: 0, availableDomains: 0, totalDomains: 4, byDomain: {} },
    metricSummaries: snapshot?.summary?.metrics || {},
    databaseIsolation: {
      role: 'target_application_database',
      pedpDatabaseIsolated: true,
    },
    bottleneckIndicators: snapshot?.bottleneckIndicators || [],
    comparison,
  };
}

async function getApplicationHistoricalMetrics({
  applicationId,
  environmentId = null,
  domain = null,
  metricName = null,
  from = null,
  to = null,
  limit = 500,
  offset = 0,
  pool = null,
}) {
  const cfg = getObservabilityConfig();
  let fromIso = null;
  let toIso = null;
  if (from && to) {
    const win = validateTimeWindow(from, to, cfg);
    fromIso = win.fromIso;
    toIso = win.toIso;
  } else if (from) {
    const d = new Date(from);
    if (!Number.isNaN(d.getTime())) fromIso = d.toISOString();
  } else if (to) {
    const d = new Date(to);
    if (!Number.isNaN(d.getTime())) toIso = d.toISOString();
  }

  const safeLimit = Math.min(cfg.maxRecordsPerRequest, Math.max(1, Number.parseInt(limit, 10) || 500));
  const safeOffset = Math.max(0, Number.parseInt(offset, 10) || 0);

  const page = await repository.queryHistoricalApplicationMetrics({
    applicationId,
    environmentId,
    domain,
    metricName,
    fromIso,
    toIso,
    limit: safeLimit,
    offset: safeOffset,
    pool,
  });

  return {
    applicationId,
    environmentId,
    availability: page.metrics.length > 0 ? AVAILABILITY_STATES.AVAILABLE : AVAILABILITY_STATES.UNAVAILABLE,
    pagination: { total: page.total, limit: safeLimit, offset: safeOffset },
    metrics: page.metrics,
  };
}

async function getApplicationHistoricalSummary({
  applicationId,
  environmentId = null,
  limit = 15,
  pool = null,
}) {
  const snapshots = await repository.listHistoricalSnapshotsForApplication({
    applicationId,
    environmentId,
    limit: Math.min(50, Math.max(1, Number.parseInt(limit, 10) || 15)),
    pool,
  });

  const recentRuns = snapshots.map((s) => ({
    snapshotUid: s.snapshotUid,
    runId: s.runId,
    providerKey: s.providerKey,
    environmentId: s.environmentId,
    windowStart: s.windowStart,
    windowEnd: s.windowEnd,
    createdAt: s.createdAt,
    coveragePercent: s.coverage?.overallPercent ?? 0,
    correlationLevel: s.correlation?.level || 'unavailable',
    indicatorCount: Array.isArray(s.bottleneckIndicators) ? s.bottleneckIndicators.length : 0,
    keyMetrics: {
      appP95LatencyMs: s.summary?.metrics?.['apm.latency.p95']?.peak ?? null,
      appErrorRatePct: s.summary?.metrics?.['apm.error.rate']?.avg ?? null,
      cpuPeakPct: s.summary?.metrics?.['infra.cpu.utilization']?.max ?? null,
      memoryPeakPct: s.summary?.metrics?.['infra.memory.utilization']?.max ?? null,
      dbPoolPeakPct: s.summary?.metrics?.['db.pool.utilization']?.max ?? null,
      eventLoopLagPeakMs: s.summary?.metrics?.['runtime.event_loop.lag']?.max ?? null,
    },
  }));

  return {
    applicationId,
    environmentId,
    availability: recentRuns.length > 0 ? AVAILABILITY_STATES.AVAILABLE : AVAILABILITY_STATES.UNAVAILABLE,
    snapshotCount: recentRuns.length,
    recentRuns,
  };
}

module.exports = {
  buildRunExecutiveOverview,
  getRunMetrics,
  getRunSummary,
  getApplicationHistoricalMetrics,
  getApplicationHistoricalSummary,
  summarizeMetricSeries,
  CANONICAL_METRICS,
};
