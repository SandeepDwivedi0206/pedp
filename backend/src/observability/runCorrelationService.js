/**
 * PEDP P5 — Run-Level Telemetry Correlation & Execution Windows Service
 *
 * Correlates a PEDP run_id with provider telemetry across:
 *   1. Explicit provider tags containing PEDP run ID (`exact`, confidence 0.98)
 *   2. Verified application + environment + service mapping within execution window (`strong_mapping`, confidence 0.85)
 *   3. Approximate time-window alignment without verified service mapping (`approximate_time_window`, confidence 0.45)
 *   4. Missing run window or missing telemetry (`unavailable`, confidence 0.0)
 *
 * Explicitly distinguishes temporal association from proven causation.
 */

const { CORRELATION_LEVELS } = require('./observabilityProvider');
const { normalizeTimestampUtc } = require('./telemetryNormalizer');

function computeExecutionWindows(runRecord = {}, mapping = null) {
  const corrCfg = mapping?.correlationConfig || mapping?.correlation_config_json || {};
  const offsetMs = Number(corrCfg.timeOffsetSec || 0) * 1000;
  const padBeforeMs = Number(corrCfg.paddingBeforeSec ?? 30) * 1000;
  const padAfterMs = Number(corrCfg.paddingAfterSec ?? 30) * 1000;

  const startedAt = runRecord.startedAt || runRecord.started_at || runRecord.createdAt || runRecord.created_at;
  const completedAt =
    runRecord.completedAt ||
    runRecord.completed_at ||
    (startedAt
      ? new Date(
          new Date(startedAt).getTime() +
            Math.max(10, Number(runRecord.config?.durationSec || runRecord.durationSec || 60)) * 1000
        ).toISOString()
      : null);

  if (!startedAt || !completedAt) {
    return null;
  }

  const startMs = new Date(startedAt).getTime() + offsetMs;
  const endMs = Math.max(startMs + 1000, new Date(completedAt).getTime() + offsetMs);

  const contract = runRecord.executionContract || runRecord.execution_contract_json || {};
  const wl = contract.workload || runRecord.workload || {};

  const warmUpSec = Math.max(0, Number(wl.warmUpSec ?? wl.rampUpSec ?? runRecord.config?.rampUpSec ?? 0));
  const coolDownSec = Math.max(0, Number(wl.coolDownSec ?? 0));

  const warmUpStartMs = startMs;
  const warmUpEndMs = Math.min(endMs, startMs + warmUpSec * 1000);
  const coolDownStartMs = Math.max(warmUpEndMs, endMs - coolDownSec * 1000);
  const steadyStartMs = warmUpEndMs;
  const steadyEndMs = coolDownStartMs;

  // Preserve exact sequential stage intervals when present on the ExecutionContract
  const rawStages = Array.isArray(wl.stages) ? wl.stages : [];
  const stages = [];
  let cursorMs = warmUpEndMs;
  const sortedStages = [...rawStages].sort(
    (a, b) => Number(a.executionOrder || 0) - Number(b.executionOrder || 0)
  );
  for (const st of sortedStages) {
    const durMs = Math.max(1000, Number(st.durationSec || 10) * 1000);
    const stStart = cursorMs;
    const stEnd = Math.min(endMs, stStart + durMs);
    stages.push({
      stageId: st.stageId || st.name || `stage-${stages.length + 1}`,
      name: st.name || st.stageId || `Stage ${stages.length + 1}`,
      executionOrder: Number(st.executionOrder || stages.length + 1),
      startUtc: new Date(stStart).toISOString(),
      endUtc: new Date(stEnd).toISOString(),
      targetVus: st.targetVus ?? null,
      targetRps: st.targetRps ?? null,
    });
    cursorMs = stEnd;
  }

  return {
    timezone: 'UTC',
    timeOffsetSec: Number(corrCfg.timeOffsetSec || 0),
    preparation: {
      startUtc: new Date(startMs - padBeforeMs).toISOString(),
      endUtc: new Date(startMs).toISOString(),
    },
    warmUp: {
      startUtc: new Date(warmUpStartMs).toISOString(),
      endUtc: new Date(warmUpEndMs).toISOString(),
      durationSec: Math.round((warmUpEndMs - warmUpStartMs) / 1000),
    },
    steadyState: {
      startUtc: new Date(steadyStartMs).toISOString(),
      endUtc: new Date(steadyEndMs).toISOString(),
      durationSec: Math.round((steadyEndMs - steadyStartMs) / 1000),
    },
    coolDown: {
      startUtc: new Date(coolDownStartMs).toISOString(),
      endUtc: new Date(endMs).toISOString(),
      durationSec: Math.round((endMs - coolDownStartMs) / 1000),
    },
    complete: {
      startUtc: new Date(startMs).toISOString(),
      endUtc: new Date(endMs).toISOString(),
      durationSec: Math.round((endMs - startMs) / 1000),
    },
    queryWindow: {
      startUtc: new Date(startMs - padBeforeMs).toISOString(),
      endUtc: new Date(endMs + padAfterMs).toISOString(),
    },
    stages,
  };
}

function classifyTimestampPhase(timestampUtc, executionWindows) {
  if (!executionWindows || !timestampUtc) return 'unknown';
  const ts = new Date(timestampUtc).getTime();
  if (Number.isNaN(ts)) return 'unknown';

  const prepStart = new Date(executionWindows.preparation.startUtc).getTime();
  const completeStart = new Date(executionWindows.complete.startUtc).getTime();
  const warmEnd = new Date(executionWindows.warmUp.endUtc).getTime();
  const steadyEnd = new Date(executionWindows.steadyState.endUtc).getTime();
  const completeEnd = new Date(executionWindows.complete.endUtc).getTime();

  if (ts >= prepStart && ts < completeStart) return 'preparation';
  if (ts >= completeStart && ts < warmEnd) return 'warm_up';
  if (ts >= warmEnd && ts < steadyEnd) return 'steady_state';
  if (ts >= steadyEnd && ts <= completeEnd) return 'cool_down';
  return 'post_window';
}

/**
 * Evaluates correlation method, confidence, and evidence without conflating
 * temporal overlap with proven causation.
 */
function evaluateRunCorrelation({
  runId,
  mapping = null,
  executionWindows = null,
  metrics = [],
  traces = [],
  matchedRunIdTagInMetrics = false,
  matchedRunIdTagInTraces = false,
} = {}) {
  if (!runId || !executionWindows) {
    return {
      runId: runId || null,
      level: CORRELATION_LEVELS.UNAVAILABLE,
      confidence: 0,
      method: 'none',
      evidence: {
        hasExecutionWindow: Boolean(executionWindows),
        hasMapping: Boolean(mapping),
        runIdTagMatched: false,
        metricsCount: metrics.length,
        tracesCount: traces.length,
      },
      causationDisclaimer:
        'Telemetry correlation unavailable because execution timestamps or provider telemetry were not present.',
    };
  }

  const hasAnyTelemetry = metrics.some((m) => m && m.value !== null) || traces.length > 0;
  if (!hasAnyTelemetry) {
    return {
      runId,
      level: CORRELATION_LEVELS.UNAVAILABLE,
      confidence: 0,
      method: 'no_telemetry_points',
      evidence: {
        hasExecutionWindow: true,
        hasMapping: Boolean(mapping),
        providerService: mapping?.providerService || null,
        providerEnv: mapping?.providerEnv || null,
        runIdTagMatched: false,
        metricsCount: 0,
        tracesCount: 0,
      },
      causationDisclaimer:
        'No telemetry datapoints were returned by the observability provider for this execution window.',
    };
  }

  const explicitRunTag =
    Boolean(matchedRunIdTagInMetrics) ||
    Boolean(matchedRunIdTagInTraces) ||
    traces.some(
      (t) =>
        t?.attributes?.['pedp.test_run_id'] === runId ||
        t?.attributes?.pedp_run_id === runId
    ) ||
    metrics.some(
      (m) =>
        m?.dimensions?.pedp_run_id === runId ||
        m?.dimensions?.['pedp.test_run_id'] === runId
    );

  if (explicitRunTag) {
    return {
      runId,
      level: CORRELATION_LEVELS.EXACT,
      confidence: 0.98,
      method: 'explicit_run_id_tag',
      evidence: {
        runIdTagMatched: true,
        matchedInMetrics: Boolean(matchedRunIdTagInMetrics),
        matchedInTraces: Boolean(matchedRunIdTagInTraces) || traces.some((t) => t?.attributes?.['pedp.test_run_id'] === runId),
        providerService: mapping?.providerService || null,
        providerEnv: mapping?.providerEnv || null,
        windowUtc: executionWindows.complete,
        metricsCount: metrics.filter((m) => m.value !== null).length,
        tracesCount: traces.length,
      },
      causationDisclaimer:
        'Exact run-ID tag correlation confirms these signals originated during this PEDP run; root-cause confirmation still requires corroborating domain evidence.',
    };
  }

  if (mapping && mapping.providerService && mapping.providerEnv) {
    return {
      runId,
      level: CORRELATION_LEVELS.STRONG_MAPPING,
      confidence: 0.85,
      method: 'application_service_env_mapping_and_window',
      evidence: {
        runIdTagMatched: false,
        hasMapping: true,
        applicationId: mapping.applicationId,
        environmentId: mapping.environmentId || null,
        providerService: mapping.providerService,
        providerEnv: mapping.providerEnv,
        customTags: mapping.customTags || {},
        windowUtc: executionWindows.complete,
        metricsCount: metrics.filter((m) => m.value !== null).length,
        tracesCount: traces.length,
      },
      causationDisclaimer:
        'Strong mapping-based correlation aligns mapped service/environment telemetry to the UTC run window. Temporal overlap alone does not prove causation if concurrent external traffic existed.',
    };
  }

  return {
    runId,
    level: CORRELATION_LEVELS.APPROXIMATE_TIME_WINDOW,
    confidence: 0.45,
    method: 'time_window_only',
    evidence: {
      runIdTagMatched: false,
      hasMapping: false,
      windowUtc: executionWindows.complete,
      metricsCount: metrics.filter((m) => m.value !== null).length,
      tracesCount: traces.length,
    },
    causationDisclaimer:
      'Approximate time-window correlation only; configure an application/service mapping or propagate X-PEDP-Run-Id tags for stronger evidence.',
  };
}

/**
 * Determines whether a specific trace span can be attributed to a PEDP run.
 * Never claims a trace belongs to a run unless correlation evidence supports it.
 */
function classifyTraceCorrelation(traceSpan, { runId, mapping, executionWindows } = {}) {
  const attrs = traceSpan?.attributes || {};
  if (runId && (attrs['pedp.test_run_id'] === runId || attrs.pedp_run_id === runId)) {
    return CORRELATION_LEVELS.EXACT;
  }
  const tsIso = normalizeTimestampUtc(traceSpan?.startTimestampUtc);
  if (tsIso && executionWindows?.complete) {
    const ts = new Date(tsIso).getTime();
    const start = new Date(executionWindows.complete.startUtc).getTime();
    const end = new Date(executionWindows.complete.endUtc).getTime();
    if (ts >= start && ts <= end) {
      if (mapping && mapping.providerService && traceSpan.serviceName === mapping.providerService) {
        return CORRELATION_LEVELS.STRONG_MAPPING;
      }
      return CORRELATION_LEVELS.APPROXIMATE_TIME_WINDOW;
    }
  }
  return CORRELATION_LEVELS.UNAVAILABLE;
}

module.exports = {
  computeExecutionWindows,
  classifyTimestampPhase,
  evaluateRunCorrelation,
  classifyTraceCorrelation,
};
