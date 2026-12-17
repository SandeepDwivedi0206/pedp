/**
 * PEDP P5 — Bounded, Fault-Tolerant Telemetry Collection Engine
 *
 * Guarantees:
 *   - Independent of JMeter execution lifecycle: a telemetry failure NEVER blocks
 *     JMeter or alters a JMeter run's COMPLETED/FAILED status.
 *   - Prevents overlapping duplicate collection via atomic PostgreSQL partial unique
 *     index + in-process active-key set.
 *   - Maintains per-provider CircuitBreaker instances across collections.
 *   - Handles partial failures cleanly (marks collection `PARTIAL` when some domains
 *     succeed and others fail or are unavailable).
 *   - Supports deterministic injectable `fetchImpl` for tests.
 */

const { getWorkerId } = require('../persistence/persistenceState');
const {
  TELEMETRY_DOMAINS,
  AVAILABILITY_STATES,
  COLLECTION_STATUSES,
  CANONICAL_METRICS,
} = require('./observabilityProvider');
const { createProviderInstance } = require('./observabilityRegistry');
const { getObservabilityConfig } = require('./observabilityConfig');
const { summarizeMetricSeries } = require('./telemetryNormalizer');
const { computeExecutionWindows, evaluateRunCorrelation } = require('./runCorrelationService');
const { analyzeBottleneckEvidence } = require('./bottleneckEvidenceService');
const { CircuitBreaker } = require('./providers/datadog/datadogClient');
const { sanitizeObservabilityMessage } = require('./observabilityErrors');
const repository = require('./observabilityRepository');

// Per-provider circuit breaker instances preserved across collection runs
const circuitBreakers = new Map();
const inFlightKeys = new Set();

function getOrCreateCircuitBreaker(providerKey, obsCfg) {
  let cb = circuitBreakers.get(providerKey);
  if (!cb) {
    cb = new CircuitBreaker({
      threshold: obsCfg.circuitBreakerThreshold,
      resetMs: obsCfg.circuitBreakerResetMs,
      providerKey,
    });
    circuitBreakers.set(providerKey, cb);
  }
  return cb;
}

function getAllCircuitBreakerStatuses() {
  const out = {};
  for (const [key, cb] of circuitBreakers.entries()) {
    out[key] = cb.getStatus();
  }
  return out;
}

function resetCollectorStateForTesting() {
  circuitBreakers.clear();
  inFlightKeys.clear();
}

function buildDomainSummary(metrics = []) {
  const grouped = new Map();
  for (const m of metrics) {
    if (!grouped.has(m.metricName)) grouped.set(m.metricName, []);
    grouped.get(m.metricName).push(m);
  }
  const metricSummaries = {};
  for (const canonicalName of Object.keys(CANONICAL_METRICS)) {
    metricSummaries[canonicalName] = summarizeMetricSeries(canonicalName, grouped.get(canonicalName) || []);
  }
  return metricSummaries;
}

function computeCoverage(domainResults = {}) {
  const domains = [
    TELEMETRY_DOMAINS.APM,
    TELEMETRY_DOMAINS.INFRASTRUCTURE,
    TELEMETRY_DOMAINS.DATABASE,
    TELEMETRY_DOMAINS.RUNTIME,
  ];
  let availableDomains = 0;
  let totalPlanned = 0;
  let totalPopulated = 0;
  const byDomain = {};

  for (const d of domains) {
    const r = domainResults[d];
    const avail = r?.availability || AVAILABILITY_STATES.UNAVAILABLE;
    if (avail === AVAILABILITY_STATES.AVAILABLE || avail === AVAILABILITY_STATES.PARTIAL) {
      availableDomains += 1;
    }
    const planned = r?.plannedMetricsCount || 0;
    const populated = r?.metricsWithDataCount || 0;
    totalPlanned += planned;
    totalPopulated += populated;
    byDomain[d] = {
      availability: avail,
      populatedMetrics: populated,
      plannedMetrics: planned,
      errorCount: (r?.errors || []).length,
    };
  }

  return {
    overallPercent: totalPlanned > 0 ? Number(((totalPopulated / totalPlanned) * 100).toFixed(1)) : 0,
    availableDomains,
    totalDomains: domains.length,
    byDomain,
  };
}

/**
 * Collects correlated telemetry for a single PEDP run + mapping + provider.
 * Never throws into JMeter execution loops when `swallowErrors: true`.
 */
async function collectTelemetryForRun({
  runRecord,
  mapping,
  providerIdOrKey = null,
  triggerSource = 'manual',
  includeTraces = true,
  obsConfigOverrides = {},
  fetchImpl = null,
  pool = null,
  swallowErrors = false,
} = {}) {
  const obsCfg = getObservabilityConfig(obsConfigOverrides);
  const runId = runRecord?.runId || runRecord?.run_id;
  const applicationId = mapping?.applicationId || runRecord?.applicationId || runRecord?.appId || 'sample-billing';
  const environmentId = mapping?.environmentId || runRecord?.environmentId || null;

  const targetProviderKey = providerIdOrKey || mapping?.providerId || mapping?.providerKey;
  if (!runId || !targetProviderKey) {
    return {
      status: COLLECTION_STATUSES.SKIPPED,
      reason: 'Missing runId or observability provider mapping',
    };
  }

  const providerBundle = await repository.getProviderWithSecretsInternal(targetProviderKey, { pool });
  if (!providerBundle || !providerBundle.provider.isActive) {
    return {
      status: COLLECTION_STATUSES.SKIPPED,
      reason: `Observability provider '${targetProviderKey}' not found or inactive`,
    };
  }

  const { provider: providerMeta, credentials } = providerBundle;
  const executionWindows = computeExecutionWindows(runRecord, mapping);
  if (!executionWindows) {
    return {
      status: COLLECTION_STATUSES.SKIPPED,
      reason: 'Run does not yet have valid execution timestamps',
    };
  }

  const windowStart = executionWindows.queryWindow.startUtc;
  const windowEnd = executionWindows.queryWindow.endUtc;
  const inflightKey = `${runId}|${providerMeta.id}|${windowStart}|${windowEnd}`;

  if (inFlightKeys.has(inflightKey)) {
    return {
      status: COLLECTION_STATUSES.SKIPPED,
      duplicate: true,
      reason: 'An identical telemetry collection is already in progress in this worker',
    };
  }
  inFlightKeys.add(inflightKey);

  let collectionRun = null;
  try {
    const claim = await repository.claimCollectionRun({
      runId,
      providerId: providerMeta.id,
      mappingId: mapping?.id || null,
      applicationId,
      environmentId,
      triggerSource,
      windowStart,
      windowEnd,
      workerId: getWorkerId(),
      pool,
    });

    if (!claim.claimed) {
      return {
        status: COLLECTION_STATUSES.SKIPPED,
        duplicate: true,
        existingCollection: claim.existing,
        reason: 'Overlapping collection already claimed in PostgreSQL',
      };
    }
    collectionRun = claim.collectionRun;

    const cb = getOrCreateCircuitBreaker(providerMeta.providerKey, obsCfg);
    const providerInstance = createProviderInstance(providerMeta, {
      credentials,
      obsConfig: obsCfg,
      fetchImpl,
      circuitBreaker: cb,
    });

    const fromMs = new Date(windowStart).getTime();
    const toMs = new Date(windowEnd).getTime();

    const domains = [
      TELEMETRY_DOMAINS.APM,
      TELEMETRY_DOMAINS.INFRASTRUCTURE,
      TELEMETRY_DOMAINS.DATABASE,
      TELEMETRY_DOMAINS.RUNTIME,
    ];

    const domainResults = {};
    const allMetrics = [];
    const partialErrors = [];
    let matchedRunIdInMetrics = false;

    // Query domains sequentially with bounded per-domain metric concurrency so total provider load stays <= maxProviderConcurrency
    for (const domain of domains) {
      const res = await providerInstance.queryDomainMetrics(domain, {
        mapping: mapping || {},
        fromMs,
        toMs,
        runId,
        concurrency: obsCfg.maxProviderConcurrency,
      });
      domainResults[domain] = res;
      if (Array.isArray(res.metrics)) allMetrics.push(...res.metrics);
      if (Array.isArray(res.errors)) partialErrors.push(...res.errors);
      if (res.matchedRunIdTag) matchedRunIdInMetrics = true;
    }

    let traceResult = { availability: AVAILABILITY_STATES.UNAVAILABLE, traces: [], matchedRunIdTag: false, errors: [] };
    if (includeTraces) {
      traceResult = await providerInstance.queryTraces({
        mapping: mapping || {},
        fromIso: windowStart,
        toIso: windowEnd,
        runId,
        executionWindows,
        limit: Math.min(100, obsCfg.maxRecordsPerRequest),
      });
      if (Array.isArray(traceResult.errors)) partialErrors.push(...traceResult.errors);
    }

    const metricSummaries = buildDomainSummary(allMetrics);
    const coverage = computeCoverage(domainResults);
    const correlation = evaluateRunCorrelation({
      runId,
      mapping,
      executionWindows,
      metrics: allMetrics,
      traces: traceResult.traces || [],
      matchedRunIdTagInMetrics: matchedRunIdInMetrics,
      matchedRunIdTagInTraces: traceResult.matchedRunIdTag,
    });

    const jmeterSummary = runRecord.summary || runRecord.summary_json || {};
    const bottleneckIndicators = analyzeBottleneckEvidence({
      runId,
      jmeterSummary,
      metricSummaries,
      telemetryMetrics: allMetrics,
      correlation,
      executionWindows,
    });

    const availability = {
      apm: domainResults.apm?.availability || AVAILABILITY_STATES.UNAVAILABLE,
      infrastructure: domainResults.infrastructure?.availability || AVAILABILITY_STATES.UNAVAILABLE,
      database: domainResults.database?.availability || AVAILABILITY_STATES.UNAVAILABLE,
      runtime: domainResults.runtime?.availability || AVAILABILITY_STATES.UNAVAILABLE,
      traces: traceResult.availability || AVAILABILITY_STATES.UNAVAILABLE,
    };

    const hasAnySuccess =
      allMetrics.some((m) => m.value !== null) ||
      (traceResult.traces && traceResult.traces.length > 0) ||
      partialErrors.length === 0;

    let finalStatus = COLLECTION_STATUSES.COMPLETED;
    if (!hasAnySuccess && partialErrors.length > 0) {
      finalStatus = COLLECTION_STATUSES.FAILED;
    } else if (partialErrors.length > 0) {
      finalStatus = COLLECTION_STATUSES.PARTIAL;
    }

    const persisted = await repository.finalizeCollectionAndPersistSnapshot({
      collectionRunId: collectionRun.id,
      runId,
      providerId: providerMeta.id,
      mappingId: mapping?.id || null,
      applicationId,
      environmentId,
      status: finalStatus,
      windowStart,
      windowEnd,
      executionWindows,
      correlation,
      availability,
      summary: {
        metrics: metricSummaries,
        databaseRole: 'target_application_database',
        pedpDatabaseIsolated: true,
      },
      bottleneckIndicators,
      coverage,
      metrics: allMetrics,
      traces: traceResult.traces || [],
      persistTraces: Boolean(obsCfg.persistTraces || includeTraces),
      partialErrors,
      errorMessage:
        finalStatus === COLLECTION_STATUSES.FAILED
          ? partialErrors.map((e) => `${e.domain}:${e.code}`).slice(0, 5).join(', ')
          : null,
      pool,
    });

    return {
      status: finalStatus,
      collectionRun: persisted.collectionRun,
      snapshot: persisted.snapshot,
      correlation,
      availability,
      coverage,
      bottleneckIndicators,
      insertedMetrics: persisted.insertedMetrics,
      insertedTraces: persisted.insertedTraces,
      partialErrors,
    };
  } catch (err) {
    const safeMsg = sanitizeObservabilityMessage(err.message);
    if (collectionRun) {
      await repository
        .finalizeCollectionAndPersistSnapshot({
          collectionRunId: collectionRun.id,
          runId,
          providerId: providerMeta.id,
          mappingId: mapping?.id || null,
          applicationId,
          environmentId,
          status: COLLECTION_STATUSES.FAILED,
          windowStart,
          windowEnd,
          errorMessage: safeMsg,
          pool,
        })
        .catch(() => {});
    }
    if (swallowErrors) {
      return {
        status: COLLECTION_STATUSES.FAILED,
        error: safeMsg,
      };
    }
    throw err;
  } finally {
    inFlightKeys.delete(inflightKey);
  }
}

module.exports = {
  getOrCreateCircuitBreaker,
  getAllCircuitBreakerStatuses,
  resetCollectorStateForTesting,
  buildDomainSummary,
  computeCoverage,
  collectTelemetryForRun,
};
