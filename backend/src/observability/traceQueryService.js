/**
 * PEDP P5 — Distributed Trace Retrieval & Correlation Service
 *
 * Returns normalized distributed trace spans for a PEDP run from persisted
 * retention-controlled snapshots (or on-demand provider query when requested).
 *
 * Safety rules:
 *   - Never exposes request/response payloads, SQL literals, or secrets.
 *   - Never claims a trace belongs to a run unless correlation evidence supports it.
 */

const { AVAILABILITY_STATES } = require('./observabilityProvider');
const { getObservabilityConfig } = require('./observabilityConfig');
const { createProviderInstance } = require('./observabilityRegistry');
const { computeExecutionWindows } = require('./runCorrelationService');
const { getOrCreateCircuitBreaker } = require('./telemetryCollector');
const repository = require('./observabilityRepository');

async function getRunTraces({
  runId,
  runDetail = null,
  providerId = null,
  service = null,
  errorOnly = false,
  operation = null,
  limit = 50,
  offset = 0,
  liveFallback = false,
  fetchImpl = null,
  pool = null,
}) {
  const cfg = getObservabilityConfig();
  const safeLimit = Math.min(200, Math.max(1, Number.parseInt(limit, 10) || 50));
  const safeOffset = Math.max(0, Number.parseInt(offset, 10) || 0);

  const snapshot = await repository.getLatestSnapshotForRun(runId, { providerId, pool });
  if (snapshot) {
    const page = await repository.getTracesForSnapshot(snapshot.id, {
      service,
      errorOnly: Boolean(errorOnly),
      operation,
      limit: safeLimit,
      offset: safeOffset,
      pool,
    });
    if (page.total > 0 || !liveFallback) {
      return {
        runId,
        source: 'historical_snapshot',
        snapshotUid: snapshot.snapshotUid,
        availability: page.traces.length > 0 ? AVAILABILITY_STATES.AVAILABLE : AVAILABILITY_STATES.UNAVAILABLE,
        correlation: snapshot.correlation,
        pagination: { total: page.total, limit: safeLimit, offset: safeOffset },
        traces: page.traces,
      };
    }
  }

  // Optional live provider fallback when trace persistence is disabled
  if (liveFallback && runDetail) {
    const applicationId = runDetail.applicationId || runDetail.appId || 'sample-billing';
    const environmentId = runDetail.environmentId || null;
    const mappings = await repository.listMappings({ applicationId, environmentId, providerId, pool });
    const mapping = mappings[0];
    if (mapping) {
      const bundle = await repository.getProviderWithSecretsInternal(mapping.providerId, { pool });
      const windows = computeExecutionWindows(runDetail, mapping);
      if (bundle && windows) {
        const cb = getOrCreateCircuitBreaker(bundle.provider.providerKey, cfg);
        const provider = createProviderInstance(bundle.provider, {
          credentials: bundle.credentials,
          obsConfig: cfg,
          fetchImpl,
          circuitBreaker: cb,
        });
        const live = await provider.queryTraces({
          mapping,
          fromIso: windows.queryWindow.startUtc,
          toIso: windows.queryWindow.endUtc,
          runId,
          executionWindows: windows,
          errorOnly: Boolean(errorOnly),
          operation,
          limit: safeLimit,
        });
        return {
          runId,
          source: 'provider_live',
          snapshotUid: snapshot?.snapshotUid || null,
          availability: live.availability,
          pagination: { total: live.traces.length, limit: safeLimit, offset: 0 },
          traces: live.traces,
          errors: live.errors,
        };
      }
    }
  }

  return {
    runId,
    source: 'none',
    snapshotUid: snapshot?.snapshotUid || null,
    availability: AVAILABILITY_STATES.UNAVAILABLE,
    pagination: { total: 0, limit: safeLimit, offset: safeOffset },
    traces: [],
  };
}

module.exports = {
  getRunTraces,
};
