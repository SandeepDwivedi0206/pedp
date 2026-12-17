/**
 * PEDP P6 — Historical Baseline Selection, Compatibility Validation & Statistical Comparison
 *
 * Prevents invalid apples-to-oranges comparisons by validating:
 *   - Application identity, Environment, Workload pattern / Scenario, Load model,
 *     VU/RPS config, Workload definition version, Journey version, Dataset characteristics,
 *     Execution duration, and Execution engine.
 *
 * Supports explicit `allowIncompatibleOverride: true` with a visible warning.
 */

const { COMPATIBILITY_LEVELS } = require('./intelligencePolicy');
const { compareTwoSamples, toFinite, round } = require('./statisticalAnalysisService');

function extractWorkloadProfile(run = {}) {
  const cfg = run.config || run.workload_config || {};
  const contract = run.executionContract || run.execution_contract_json || {};
  const workloadDef = contract.workload || {};
  return {
    applicationId: run.appId || run.applicationId || run.application_id || null,
    environmentId: run.environmentId || run.environment_id || null,
    scenario: run.scenario || null,
    testType: run.testType || run.test_type || null,
    workloadPattern: workloadDef.pattern || run.scenario || null,
    loadModel: workloadDef.loadModel || cfg.loadModel || 'vu',
    users: toFinite(cfg.users ?? workloadDef.targetVus ?? run.summary?.peakConcurrentUsers),
    targetRps: toFinite(cfg.targetRps ?? workloadDef.targetRps),
    durationSeconds: toFinite(cfg.durationSeconds ?? cfg.duration ?? run.elapsedSeconds ?? run.elapsed_seconds),
    workloadKey: run.workloadKey || run.workload_key || workloadDef.workloadKey || null,
    workloadVersion: toFinite(run.workloadVersion ?? run.workload_version ?? workloadDef.version),
    journeyKey: run.journeyKey || run.journey_key || contract.journey?.journeyKey || null,
    journeyVersion: toFinite(run.journeyVersion ?? run.journey_version ?? contract.journey?.version),
    datasetKey: run.datasetKey || run.dataset_key || contract.dataset?.datasetKey || null,
    datasetVersion: toFinite(run.datasetVersion ?? run.dataset_version ?? contract.dataset?.version),
    datasetChecksum: run.datasetChecksumSha256 || run.dataset_checksum_sha256 || null,
    executionEngine: run.executor || run.execution_engine || 'apache-jmeter-5.6.3',
  };
}

/**
 * Validates compatibility between a candidate run and a baseline run.
 * Returns { status, checks, blockingReasons, partialWarnings, overrideApplied, overrideWarning }.
 */
function evaluateBaselineCompatibility(currentRun, baselineRun, { allowIncompatibleOverride = false } = {}) {
  if (!currentRun || !baselineRun) {
    return {
      status: COMPATIBILITY_LEVELS.UNAVAILABLE,
      comparable: false,
      checks: [],
      blockingReasons: ['No baseline run available for comparison'],
      partialWarnings: [],
      overrideApplied: false,
      overrideWarning: null,
    };
  }

  const cur = extractWorkloadProfile(currentRun);
  const base = extractWorkloadProfile(baselineRun);
  const checks = [];
  const blockingReasons = [];
  const partialWarnings = [];

  const addCheck = (dimension, baselineVal, currentVal, severity, passed, detail) => {
    checks.push({ dimension, baseline: baselineVal, current: currentVal, severity, passed, detail });
    if (!passed) {
      if (severity === 'blocking') blockingReasons.push(detail);
      else partialWarnings.push(detail);
    }
  };

  // 1. Application identity (blocking)
  addCheck(
    'application_identity',
    base.applicationId,
    cur.applicationId,
    'blocking',
    !base.applicationId || !cur.applicationId || base.applicationId === cur.applicationId,
    `Application mismatch ('${cur.applicationId}' vs baseline '${base.applicationId}')`
  );

  // 2. Environment (blocking)
  addCheck(
    'environment',
    base.environmentId,
    cur.environmentId,
    'blocking',
    !base.environmentId || !cur.environmentId || base.environmentId === cur.environmentId,
    `Environment mismatch ('${cur.environmentId}' vs baseline '${base.environmentId}')`
  );

  // 3. Workload pattern / scenario (blocking)
  const sameScenario = base.scenario === cur.scenario;
  const samePattern = base.workloadPattern === cur.workloadPattern;
  addCheck(
    'workload_pattern',
    base.workloadPattern || base.scenario,
    cur.workloadPattern || cur.scenario,
    'blocking',
    sameScenario || samePattern,
    `Workload pattern/scenario differs ('${cur.workloadPattern || cur.scenario}' vs baseline '${base.workloadPattern || base.scenario}')`
  );

  // 4. Load model (blocking if both explicitly set and differ)
  addCheck(
    'load_model',
    base.loadModel,
    cur.loadModel,
    'blocking',
    base.loadModel === cur.loadModel,
    `Load model differs ('${cur.loadModel}' vs baseline '${base.loadModel}')`
  );

  // 5. Execution engine (blocking)
  addCheck(
    'execution_engine',
    base.executionEngine,
    cur.executionEngine,
    'blocking',
    base.executionEngine === cur.executionEngine,
    `Execution engine differs ('${cur.executionEngine}' vs baseline '${base.executionEngine}')`
  );

  // 6. VU / RPS configuration (>35% difference is blocking; 15-35% is partial warning)
  if (base.users !== null && cur.users !== null && base.users > 0) {
    const ratioDiff = Math.abs(cur.users - base.users) / base.users;
    if (ratioDiff > 0.35) {
      addCheck(
        'vu_configuration',
        base.users,
        cur.users,
        'blocking',
        false,
        `Virtual user concurrency differs by ${Math.round(ratioDiff * 100)}% (${cur.users} VUs vs baseline ${base.users} VUs)`
      );
    } else if (ratioDiff > 0.15) {
      addCheck(
        'vu_configuration',
        base.users,
        cur.users,
        'warning',
        false,
        `Virtual user concurrency differs modestly by ${Math.round(ratioDiff * 100)}% (${cur.users} vs ${base.users} VUs)`
      );
    } else {
      addCheck('vu_configuration', base.users, cur.users, 'info', true, 'Virtual user configuration matches');
    }
  }

  if (base.targetRps !== null && cur.targetRps !== null && base.targetRps > 0) {
    const rpsDiff = Math.abs(cur.targetRps - base.targetRps) / base.targetRps;
    addCheck(
      'rps_configuration',
      base.targetRps,
      cur.targetRps,
      rpsDiff > 0.35 ? 'blocking' : 'warning',
      rpsDiff <= 0.15,
      `Target RPS differs by ${Math.round(rpsDiff * 100)}% (${cur.targetRps} vs baseline ${base.targetRps})`
    );
  }

  // 7. Workload definition version (partial warning if version changed)
  if (base.workloadKey || cur.workloadKey) {
    const sameKey = base.workloadKey === cur.workloadKey;
    const sameVer = base.workloadVersion === cur.workloadVersion;
    addCheck(
      'workload_version',
      base.workloadKey ? `${base.workloadKey}@v${base.workloadVersion ?? '?'}` : null,
      cur.workloadKey ? `${cur.workloadKey}@v${cur.workloadVersion ?? '?'}` : null,
      sameKey ? 'warning' : 'blocking',
      sameKey && sameVer,
      sameKey
        ? `Workload definition version changed (v${base.workloadVersion} -> v${cur.workloadVersion})`
        : `Workload definition key differs ('${cur.workloadKey}' vs '${base.workloadKey}')`
    );
  }

  // 8. Journey version (partial warning if version changed, blocking if completely different journey)
  if (base.journeyKey || cur.journeyKey) {
    const sameJourney = base.journeyKey === cur.journeyKey;
    const sameJVer = base.journeyVersion === cur.journeyVersion;
    addCheck(
      'journey_version',
      base.journeyKey ? `${base.journeyKey}@v${base.journeyVersion ?? '?'}` : null,
      cur.journeyKey ? `${cur.journeyKey}@v${cur.journeyVersion ?? '?'}` : null,
      sameJourney ? 'warning' : 'blocking',
      sameJourney && sameJVer,
      sameJourney
        ? `Journey version changed (v${base.journeyVersion} -> v${cur.journeyVersion})`
        : `Journey differs ('${cur.journeyKey}' vs '${base.journeyKey}')`
    );
  }

  // 9. Dataset characteristics (partial warning)
  if (base.datasetKey || cur.datasetKey || base.datasetChecksum || cur.datasetChecksum) {
    const sameDs =
      base.datasetKey === cur.datasetKey &&
      base.datasetVersion === cur.datasetVersion &&
      (!base.datasetChecksum || !cur.datasetChecksum || base.datasetChecksum === cur.datasetChecksum);
    addCheck(
      'dataset_characteristics',
      base.datasetKey ? `${base.datasetKey}@v${base.datasetVersion ?? '?'}` : base.datasetChecksum,
      cur.datasetKey ? `${cur.datasetKey}@v${cur.datasetVersion ?? '?'}` : cur.datasetChecksum,
      'warning',
      sameDs,
      'Dataset key, version, or checksum changed between baseline and current run'
    );
  }

  // 10. Execution duration (>50% duration difference is partial warning)
  if (base.durationSeconds !== null && cur.durationSeconds !== null && base.durationSeconds > 0) {
    const durDiff = Math.abs(cur.durationSeconds - base.durationSeconds) / base.durationSeconds;
    addCheck(
      'execution_duration',
      base.durationSeconds,
      cur.durationSeconds,
      'warning',
      durDiff <= 0.5,
      `Execution duration differs by ${Math.round(durDiff * 100)}% (${cur.durationSeconds}s vs baseline ${base.durationSeconds}s)`
    );
  }

  let status = COMPATIBILITY_LEVELS.COMPATIBLE;
  let overrideApplied = false;
  let overrideWarning = null;

  if (blockingReasons.length > 0) {
    if (allowIncompatibleOverride) {
      status = COMPATIBILITY_LEVELS.INCOMPATIBLE_OVERRIDE;
      overrideApplied = true;
      overrideWarning = `Incompatible baseline comparison explicitly overridden: ${blockingReasons.join('; ')}. Treat regression findings with caution.`;
    } else {
      status = COMPATIBILITY_LEVELS.INCOMPATIBLE;
    }
  } else if (partialWarnings.length > 0) {
    status = COMPATIBILITY_LEVELS.PARTIALLY_COMPATIBLE;
  }

  const comparable =
    status === COMPATIBILITY_LEVELS.COMPATIBLE ||
    status === COMPATIBILITY_LEVELS.PARTIALLY_COMPATIBLE ||
    status === COMPATIBILITY_LEVELS.INCOMPATIBLE_OVERRIDE;

  return {
    status,
    comparable,
    checks,
    blockingReasons,
    partialWarnings,
    overrideApplied,
    overrideWarning,
  };
}

function getTelemetryPeak(telemetrySummary = {}, metricName) {
  const m = telemetrySummary?.metricSummaries?.[metricName];
  if (!m || m.availability !== 'available') return null;
  return toFinite(m.peak ?? m.max ?? m.avg);
}

/**
 * Full baseline statistical comparison across JMeter KPIs, per-endpoint metrics,
 * and P5 observability domains (Infrastructure, Database, Runtime).
 */
function buildBaselineComparison({
  currentRun,
  baselineRun,
  baselineRecord = null,
  selectionSource = 'none',
  currentTelemetry = null,
  baselineTelemetry = null,
  allowIncompatibleOverride = false,
} = {}) {
  const compatibility = evaluateBaselineCompatibility(currentRun, baselineRun, {
    allowIncompatibleOverride,
  });

  if (!baselineRun || !currentRun?.summary || !baselineRun?.summary) {
    return {
      baselineRunId: baselineRun?.runId || baselineRecord?.runId || null,
      baselineId: baselineRecord?.id || null,
      selectionSource,
      compatibility,
      metricDeltas: {},
      endpointDeltas: [],
      statisticalSummary: {
        comparable: false,
        evaluatedMetricsCount: 0,
        statisticallySignificantCount: 0,
      },
      limitations: [
        !baselineRun
          ? 'No compatible historical baseline exists for this application, environment, and workload.'
          : 'Baseline or current run lacks measured summary metrics.',
      ],
    };
  }

  const curSum = currentRun.summary;
  const baseSum = baselineRun.summary;
  const curSeries = Array.isArray(currentRun.timeSeries) ? currentRun.timeSeries : [];
  const baseSeries = Array.isArray(baselineRun.timeSeries) ? baselineRun.timeSeries : [];
  const baseCount = toFinite(baseSum.totalRequests);
  const curCount = toFinite(curSum.totalRequests);

  const coreSpecs = [
    { key: 'avgResponseTimeMs', seriesKey: 'avgResponseTimeMs', higherIsWorse: true, unit: 'ms' },
    { key: 'medianResponseTimeMs', seriesKey: 'medianResponseTimeMs', higherIsWorse: true, unit: 'ms' },
    { key: 'p90ResponseTimeMs', seriesKey: 'p90ResponseTimeMs', higherIsWorse: true, unit: 'ms' },
    { key: 'p95ResponseTimeMs', seriesKey: 'p95ResponseTimeMs', higherIsWorse: true, unit: 'ms' },
    { key: 'p99ResponseTimeMs', seriesKey: 'p99ResponseTimeMs', higherIsWorse: true, unit: 'ms' },
    { key: 'throughputRps', seriesKey: 'throughputRps', higherIsWorse: false, unit: 'req/s' },
    { key: 'errorRatePct', seriesKey: 'errorRatePct', higherIsWorse: true, unit: '%' },
    { key: 'totalRequests', seriesKey: null, higherIsWorse: false, unit: 'count' },
  ];

  const metricDeltas = {};
  const limitations = [];

  for (const spec of coreSpecs) {
    const baseVal =
      spec.key === 'medianResponseTimeMs'
        ? toFinite(baseSum.medianResponseTimeMs ?? baseSum.p50ResponseTimeMs)
        : toFinite(baseSum[spec.key]);
    const curVal =
      spec.key === 'medianResponseTimeMs'
        ? toFinite(curSum.medianResponseTimeMs ?? curSum.p50ResponseTimeMs)
        : toFinite(curSum[spec.key]);

    const cmp = compareTwoSamples({
      baselineValue: baseVal,
      currentValue: curVal,
      baselineSamples: spec.seriesKey ? baseSeries.map((pt) => pt?.[spec.seriesKey]) : [],
      currentSamples: spec.seriesKey ? curSeries.map((pt) => pt?.[spec.seriesKey]) : [],
      baselineCount: baseCount,
      currentCount: curCount,
      higherIsWorse: spec.higherIsWorse,
    });
    metricDeltas[spec.key] = { ...cmp, unit: spec.unit, domain: 'jmeter' };
  }

  // Cross-domain telemetry baseline comparison (CPU, Memory, DB latency, DB pool, Runtime event loop)
  const telSpecs = [
    { key: 'infra.cpu.utilization', domain: 'infrastructure', unit: '%', higherIsWorse: true },
    { key: 'infra.memory.utilization', domain: 'infrastructure', unit: '%', higherIsWorse: true },
    { key: 'db.query.latency', domain: 'database', unit: 'ms', higherIsWorse: true },
    { key: 'db.pool.utilization', domain: 'database', unit: '%', higherIsWorse: true },
    { key: 'runtime.event_loop.lag', domain: 'runtime', unit: 'ms', higherIsWorse: true },
    { key: 'runtime.memory.heap_used', domain: 'runtime', unit: 'MB', higherIsWorse: true },
  ];

  for (const ts of telSpecs) {
    const baseVal = getTelemetryPeak(baselineTelemetry?.summary, ts.key);
    const curVal = getTelemetryPeak(currentTelemetry?.summary, ts.key);
    if (baseVal === null && curVal === null) continue;
    const basePts = (baselineTelemetry?.metrics || []).filter((m) => m.metricName === ts.key).map((m) => m.value);
    const curPts = (currentTelemetry?.metrics || []).filter((m) => m.metricName === ts.key).map((m) => m.value);
    const cmp = compareTwoSamples({
      baselineValue: baseVal,
      currentValue: curVal,
      baselineSamples: basePts,
      currentSamples: curPts,
      baselineCount: basePts.length,
      currentCount: curPts.length,
      higherIsWorse: ts.higherIsWorse,
    });
    metricDeltas[ts.key] = { ...cmp, unit: ts.unit, domain: ts.domain };
  }

  // Per-endpoint statistical delta comparison
  const endpointDeltas = [];
  const curEndpoints = curSum.endpoints || {};
  const baseEndpoints = baseSum.endpoints || {};
  for (const [endpoint, curEp] of Object.entries(curEndpoints)) {
    if (endpoint.startsWith('TX_')) continue;
    const baseEp = baseEndpoints[endpoint];
    if (!baseEp) continue;

    const p95Cmp = compareTwoSamples({
      baselineValue: baseEp.p95Ms,
      currentValue: curEp.p95Ms,
      baselineCount: baseEp.samples,
      currentCount: curEp.samples,
      higherIsWorse: true,
    });
    const avgCmp = compareTwoSamples({
      baselineValue: baseEp.avgMs,
      currentValue: curEp.avgMs,
      baselineCount: baseEp.samples,
      currentCount: curEp.samples,
      higherIsWorse: true,
    });
    const errDeltaPts =
      toFinite(curEp.errorPct) !== null && toFinite(baseEp.errorPct) !== null
        ? round(Number(curEp.errorPct) - Number(baseEp.errorPct), 3)
        : null;

    endpointDeltas.push({
      endpoint,
      baselineSamples: toFinite(baseEp.samples),
      currentSamples: toFinite(curEp.samples),
      p95: p95Cmp,
      avg: avgCmp,
      baselineErrorPct: toFinite(baseEp.errorPct),
      currentErrorPct: toFinite(curEp.errorPct),
      errorDeltaPts: errDeltaPts,
    });
  }

  if (compatibility.status === COMPATIBILITY_LEVELS.INCOMPATIBLE) {
    limitations.push(
      `Runs are incompatible (${compatibility.blockingReasons.join('; ')}); regression evaluation against baseline is suppressed unless explicitly overridden.`
    );
  }
  if (compatibility.overrideWarning) {
    limitations.push(compatibility.overrideWarning);
  }
  if (compatibility.partialWarnings.length > 0) {
    limitations.push(`Partial compatibility notes: ${compatibility.partialWarnings.join('; ')}.`);
  }
  if (!curSeries.length || !baseSeries.length) {
    limitations.push(
      'Raw per-request latency samples or multi-bucket time-series were partially unavailable; statistical p-values reflect only available bucket series.'
    );
  }

  const evaluated = Object.values(metricDeltas).filter((d) => d.comparable);
  const sigCount = evaluated.filter((d) => d.statisticalSignificance === 'statistically_significant').length;

  return {
    baselineRunId: baselineRun.runId,
    baselineId: baselineRecord?.id || null,
    baselineVersion: baselineRecord?.version || null,
    selectionSource,
    compatibility,
    metricDeltas,
    endpointDeltas,
    statisticalSummary: {
      comparable: compatibility.comparable,
      evaluatedMetricsCount: evaluated.length,
      statisticallySignificantCount: sigCount,
      baselineSampleSize: baseCount,
      currentSampleSize: curCount,
    },
    limitations,
  };
}

module.exports = {
  extractWorkloadProfile,
  evaluateBaselineCompatibility,
  buildBaselineComparison,
};
