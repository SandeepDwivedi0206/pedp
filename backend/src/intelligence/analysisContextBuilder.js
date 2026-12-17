/**
 * PEDP P6 — Immutable Analysis Context Builder
 *
 * Collects run metadata, JTL time-series, versioned baseline, P3 SLA profile,
 * and P5 historical observability telemetry/traces for a run.
 * Sanitizes all untrusted strings and never exposes credentials or raw payloads.
 */

const fs = require('fs');
const path = require('path');
const config = require('../config/env');
const db = require('../db/pool');
const runQueueRepository = require('../persistence/runQueueRepository');
const slaAndBaselineRepository = require('../persistence/slaAndBaselineRepository');
const observabilityRepository = require('../observability/observabilityRepository');
const { parseJtlFile } = require('../../../analysis/jtlNormalizer');
const { sanitizeUntrustedText } = require('./intelligencePolicy');

function loadTimeSeriesFromDiskIfNeeded(run) {
  if (Array.isArray(run?.timeSeries) && run.timeSeries.length > 0) {
    return run.timeSeries;
  }
  if (!run?.runId) return [];
  try {
    const resultsDir = process.env.JMETER_RESULTS_DIR || config.jmeter.resultsDir;
    const jtlPath = path.join(resultsDir, run.runId, 'results.jtl');
    if (fs.existsSync(jtlPath)) {
      const parsed = parseJtlFile(jtlPath, { expectedRunId: run.runId });
      if (parsed.valid && Array.isArray(parsed.timeSeries)) {
        return parsed.timeSeries;
      }
    }
  } catch {
    // Non-fatal: run may have purged disk artifacts; summary metrics still exist in PostgreSQL
  }
  return [];
}

async function resolveBaselineCandidate({ run, explicitBaselineRunId = null, pool = null }) {
  // 1. Explicit baseline run requested by operator
  if (explicitBaselineRunId) {
    const bRun = await runQueueRepository.getRunById(explicitBaselineRunId, { pool });
    if (bRun) {
      bRun.timeSeries = loadTimeSeriesFromDiskIfNeeded(bRun);
      return { baselineRun: bRun, baselineRecord: null, selectionSource: 'explicit_run' };
    }
  }

  // 2. Active versioned baseline in perf_baselines for (app, env, scenario)
  const activeBaseline = await slaAndBaselineRepository.getActiveBaseline({
    applicationId: run.appId,
    environmentId: run.environmentId,
    scenario: run.scenario,
    pool,
  });
  if (activeBaseline && activeBaseline.runId && activeBaseline.runId !== run.runId) {
    const bRun = await runQueueRepository.getRunById(activeBaseline.runId, { pool });
    if (bRun) {
      bRun.timeSeries = loadTimeSeriesFromDiskIfNeeded(bRun);
      return { baselineRun: bRun, baselineRecord: activeBaseline, selectionSource: 'perf_baselines_active' };
    }
  }

  // 3. Fallback: most recent prior COMPLETED run for the exact same (app, env, scenario, workload)
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const res = await queryFn(
    `SELECT run_id FROM perf_runs
     WHERE application_id = $1
       AND ($2::text IS NULL OR environment_id = $2)
       AND scenario = $3
       AND status = 'COMPLETED'
       AND summary_json IS NOT NULL
       AND run_id <> $4
     ORDER BY COALESCE(completed_at, created_at) DESC
     LIMIT 1`,
    [run.appId, run.environmentId || null, run.scenario, run.runId]
  );
  if (res.rows.length > 0) {
    const prevRun = await runQueueRepository.getRunById(res.rows[0].run_id, { pool });
    if (prevRun) {
      prevRun.timeSeries = loadTimeSeriesFromDiskIfNeeded(prevRun);
      return { baselineRun: prevRun, baselineRecord: null, selectionSource: 'previous_completed_run' };
    }
  }

  return { baselineRun: null, baselineRecord: null, selectionSource: 'none' };
}

async function resolveSlaProfile({ run, slaProfileKey = null, pool = null }) {
  const profiles = await slaAndBaselineRepository.listSlaProfiles({
    applicationId: run.appId,
    environmentId: run.environmentId,
    scenario: run.scenario,
    pool,
  });
  if (slaProfileKey) {
    const exact = profiles.find((p) => p.profileKey === slaProfileKey);
    if (exact) return exact;
  }
  return profiles[0] || null;
}

async function loadTelemetryForRun(runId, { pool = null } = {}) {
  if (!runId) return null;
  try {
    const snapshots = await observabilityRepository.listSnapshotsForRun(runId, { pool });
    const latest = snapshots[0] || null;
    if (!latest) return null;

    const metrics = await observabilityRepository.listMetricsForSnapshot(latest.id, { limit: 2000, pool });
    const traces = await observabilityRepository.listTracesForRun(runId, { limit: 200, pool });
    const provider = latest.providerId
      ? await observabilityRepository.getProvider(latest.providerId, { pool }).catch(() => null)
      : null;

    // Sanitize trace attributes to protect against prompt injection or secret leakage
    const safeTraces = traces.map((t) => ({
      traceId: sanitizeUntrustedText(t.traceId, 128),
      spanId: sanitizeUntrustedText(t.spanId, 128),
      parentSpanId: t.parentSpanId ? sanitizeUntrustedText(t.parentSpanId, 128) : null,
      serviceName: sanitizeUntrustedText(t.serviceName, 128),
      operationName: sanitizeUntrustedText(t.operationName, 128),
      resourceName: sanitizeUntrustedText(t.resourceName, 200),
      startTimestampUtc: t.startTimestampUtc,
      durationMs: t.durationMs,
      status: t.status,
      isError: Boolean(t.isError),
      correlationLevel: t.correlationLevel,
      providerUrl: t.providerUrl || null,
    }));

    return {
      snapshotId: latest.id,
      snapshotUid: latest.snapshotUid,
      providerId: latest.providerId,
      providerType: provider?.providerType || 'datadog',
      providerName: provider?.displayName || 'Datadog',
      windowStart: latest.windowStart,
      windowEnd: latest.windowEnd,
      executionWindows: latest.executionWindows || {},
      summary: latest.summary || {},
      coverage: latest.coverage || {},
      correlation: latest.correlation || { level: 'unavailable', confidence: 0 },
      p5BottleneckIndicators: latest.bottleneckIndicators || [],
      metrics,
      traces: safeTraces,
    };
  } catch {
    return null;
  }
}

async function buildAnalysisContext({
  runId,
  runOverride = null,
  baselineRunId = null,
  baselineRunOverride = null,
  slaProfileKey = null,
  slaProfileOverride = null,
  telemetryOverride = null,
  baselineTelemetryOverride = null,
  pool = null,
} = {}) {
  const run = runOverride || (await runQueueRepository.getRunById(runId, { pool }));
  if (!run) {
    return null;
  }
  run.timeSeries = loadTimeSeriesFromDiskIfNeeded(run);

  let baselineInfo;
  if (baselineRunOverride) {
    baselineInfo = {
      baselineRun: baselineRunOverride,
      baselineRecord: null,
      selectionSource: 'override',
    };
  } else {
    baselineInfo = await resolveBaselineCandidate({ run, explicitBaselineRunId: baselineRunId, pool });
  }

  const slaProfile =
    slaProfileOverride !== undefined && slaProfileOverride !== null
      ? slaProfileOverride
      : await resolveSlaProfile({ run, slaProfileKey, pool });

  const telemetry =
    telemetryOverride !== undefined && telemetryOverride !== null
      ? telemetryOverride
      : await loadTelemetryForRun(run.runId, { pool });

  const baselineTelemetry =
    baselineTelemetryOverride !== undefined && baselineTelemetryOverride !== null
      ? baselineTelemetryOverride
      : baselineInfo.baselineRun?.runId
        ? await loadTelemetryForRun(baselineInfo.baselineRun.runId, { pool })
        : null;

  const observationWindow = {
    startUtc: run.startedAt || run.requestedAt || null,
    endUtc: run.endedAt || new Date().toISOString(),
    elapsedSeconds: run.elapsedSeconds ?? null,
    steadyState: telemetry?.executionWindows?.steadyState || null,
  };

  // Explicit data coverage map
  const presentDomains = [];
  const missingDomains = [];
  if (run.summary) presentDomains.push('jmeter');
  else missingDomains.push('jmeter');

  const metricSums = telemetry?.summary?.metricSummaries || {};
  const hasDomainMetric = (prefix) =>
    Object.entries(metricSums).some(([k, v]) => k.startsWith(prefix) && v?.availability === 'available');

  for (const [domain, prefix] of [
    ['apm', 'apm.'],
    ['infrastructure', 'infra.'],
    ['database', 'db.'],
    ['runtime', 'runtime.'],
  ]) {
    if (hasDomainMetric(prefix)) presentDomains.push(domain);
    else missingDomains.push(domain);
  }
  if ((telemetry?.traces || []).length > 0) presentDomains.push('traces');
  else missingDomains.push('traces');

  const dataCoverage = {
    presentDomains,
    missingDomains,
    hasBaseline: Boolean(baselineInfo.baselineRun),
    hasSlaProfile: Boolean(slaProfile),
    hasTimeSeries: Array.isArray(run.timeSeries) && run.timeSeries.length > 0,
    telemetryCorrelationLevel: telemetry?.correlation?.level || 'unavailable',
    telemetrySnapshotUid: telemetry?.snapshotUid || null,
  };

  return {
    run,
    baselineRun: baselineInfo.baselineRun,
    baselineRecord: baselineInfo.baselineRecord,
    baselineSelectionSource: baselineInfo.selectionSource,
    slaProfile,
    telemetry,
    baselineTelemetry,
    traces: telemetry?.traces || [],
    observationWindow,
    dataCoverage,
  };
}

module.exports = {
  buildAnalysisContext,
  loadTimeSeriesFromDiskIfNeeded,
};
