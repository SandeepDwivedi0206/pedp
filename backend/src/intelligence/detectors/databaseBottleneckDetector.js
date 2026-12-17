/**
 * PEDP P6 — Target Database Bottleneck & Regression Detector
 * Evaluates target application PostgreSQL connection pool saturation,
 * query latency regressions, lock waits, deadlocks, and DB CPU saturation.
 */

const { ALGORITHM_VERSION, FINDING_SEVERITIES } = require('../intelligencePolicy');
const { toFinite, round } = require('../statisticalAnalysisService');

function readAvail(telemetry, metricName, stat = 'max') {
  const m = telemetry?.summary?.metricSummaries?.[metricName];
  if (!m || m.availability !== 'available') return null;
  return toFinite(m[stat] ?? m.peak ?? m.max ?? m.avg);
}

function detectDatabaseBottlenecks({ telemetry, baselineComparison, thresholds, observationWindow, registerEvidence }) {
  const findings = [];
  if (!telemetry?.summary?.metricSummaries) return findings;

  const provider = telemetry.providerType || 'datadog';
  const corrLevel = telemetry.correlation?.level || 'approximate_time_window';
  const conf = corrLevel === 'exact' || corrLevel === 'strong_mapping' ? 'high' : 'medium';

  // 1. Connection Pool Saturation
  const poolPeak = readAvail(telemetry, 'db.pool.utilization', 'max');
  const poolWait = readAvail(telemetry, 'db.pool.wait_time', 'max');
  const activeConns = readAvail(telemetry, 'db.connections.active', 'max');
  if (poolPeak !== null && poolPeak >= thresholds.dbPoolWarningPct) {
    const basePool = baselineComparison?.metricDeltas?.['db.pool.utilization']?.baselineValue ?? null;
    const severity =
      poolPeak >= thresholds.dbPoolCriticalPct || (poolWait !== null && poolWait > 50)
        ? FINDING_SEVERITIES.CRITICAL
        : FINDING_SEVERITIES.MAJOR;
    const evidenceUid = registerEvidence({
      domain: 'database',
      evidenceType: 'db_pool_saturation',
      classification: 'observed_fact',
      metricName: 'db.pool.utilization',
      observedValue: round(poolPeak, 2),
      baselineValue: basePool,
      unit: '%',
      observationWindow,
      sourceProvider: provider,
      correlationLevel: corrLevel,
      summaryText: `Target database connection pool utilization peaked at ${round(poolPeak, 2)}%${activeConns !== null ? ` (${round(activeConns, 0)} active connections)` : ''}${poolWait !== null ? `, max wait ${round(poolWait, 1)} ms` : ''}.`,
      details: { activeConns, poolWaitMs: poolWait, databaseRole: 'target_application_database' },
    });
    findings.push({
      findingUid: 'reg-db-pool-saturation',
      findingType: 'regression',
      detectorName: 'databaseBottleneckDetector',
      algorithmVersion: ALGORITHM_VERSION,
      category: 'Database — Connections',
      severity,
      title: `Target database connection pool saturation (${round(poolPeak, 1)}%)`,
      description: `Target application database connection pool reached ${round(poolPeak, 2)}% utilization (>= ${thresholds.dbPoolWarningPct}% threshold).`,
      metricName: 'db.pool.utilization',
      endpointName: null,
      baselineValue: basePool,
      observedValue: round(poolPeak, 2),
      absoluteDelta: basePool !== null ? round(poolPeak - basePool, 2) : round(poolPeak - thresholds.dbPoolWarningPct, 2),
      percentageDelta: basePool && basePool > 0 ? round(((poolPeak - basePool) / basePool) * 100, 2) : null,
      thresholdValue: thresholds.dbPoolWarningPct,
      unit: '%',
      observationWindow,
      evidenceRefs: [evidenceUid],
      dataCoverage: 'available',
      confidenceLevel: conf,
      details: { activeConns, poolWaitMs: poolWait, databaseRole: 'target_application_database' },
    });
  }

  // 2. Database Query Latency Regression or Elevation
  const dbQueryPeak = readAvail(telemetry, 'db.query.latency', 'max');
  const dbQueryDelta = baselineComparison?.compatibility?.comparable
    ? baselineComparison.metricDeltas?.['db.query.latency']
    : null;
  if (dbQueryPeak !== null) {
    const regPct = dbQueryDelta?.comparable ? toFinite(dbQueryDelta.percentageDelta) : null;
    const isBaselineReg = regPct !== null && regPct >= thresholds.dbQueryLatencyWarningPct;
    const isAbsoluteHigh = dbQueryPeak >= thresholds.dbQueryP95Ms;
    if (isBaselineReg || isAbsoluteHigh) {
      const baseVal = dbQueryDelta?.baselineValue ?? null;
      const severity =
        (regPct !== null && regPct >= thresholds.dbQueryLatencyCriticalPct) || dbQueryPeak >= thresholds.dbQueryP95Ms * 2
          ? FINDING_SEVERITIES.CRITICAL
          : FINDING_SEVERITIES.MAJOR;
      const evidenceUid = registerEvidence({
        domain: 'database',
        evidenceType: 'db_query_latency',
        classification: 'observed_fact',
        metricName: 'db.query.latency',
        observedValue: round(dbQueryPeak, 2),
        baselineValue: baseVal,
        unit: 'ms',
        observationWindow,
        sourceProvider: provider,
        correlationLevel: corrLevel,
        summaryText: `Target DB query latency peaked at ${round(dbQueryPeak, 2)} ms${baseVal !== null ? ` vs baseline ${baseVal} ms (+${regPct}%)` : ` (threshold ${thresholds.dbQueryP95Ms} ms)`}.`,
        details: { databaseRole: 'target_application_database' },
      });
      findings.push({
        findingUid: 'reg-db-query-latency',
        findingType: 'regression',
        detectorName: 'databaseBottleneckDetector',
        algorithmVersion: ALGORITHM_VERSION,
        category: 'Database — Query Latency',
        severity,
        title: isBaselineReg
          ? `Database query latency regressed by +${regPct}% (${round(dbQueryPeak, 1)} ms peak)`
          : `Elevated target database query latency (${round(dbQueryPeak, 1)} ms peak)`,
        description: `Target application database query latency reached ${round(dbQueryPeak, 2)} ms during the execution window.`,
        metricName: 'db.query.latency',
        endpointName: null,
        baselineValue: baseVal,
        observedValue: round(dbQueryPeak, 2),
        absoluteDelta: baseVal !== null ? round(dbQueryPeak - baseVal, 2) : round(dbQueryPeak - thresholds.dbQueryP95Ms, 2),
        percentageDelta: regPct,
        thresholdValue: thresholds.dbQueryP95Ms,
        unit: 'ms',
        observationWindow,
        evidenceRefs: [evidenceUid],
        dataCoverage: 'available',
        confidenceLevel: conf,
        details: { databaseRole: 'target_application_database' },
      });
    }
  }

  // 3. Lock Waits & Deadlocks
  const lockWaits = readAvail(telemetry, 'db.locks.waiting', 'max');
  const deadlocks = readAvail(telemetry, 'db.deadlocks.count', 'sum') ?? readAvail(telemetry, 'db.deadlocks.count', 'max');
  if ((lockWaits !== null && lockWaits >= 3) || (deadlocks !== null && deadlocks >= 1)) {
    const evidenceUid = registerEvidence({
      domain: 'database',
      evidenceType: 'db_lock_contention',
      classification: 'observed_fact',
      metricName: deadlocks >= 1 ? 'db.deadlocks.count' : 'db.locks.waiting',
      observedValue: round(deadlocks >= 1 ? deadlocks : lockWaits, 2),
      baselineValue: 0,
      unit: 'count',
      observationWindow,
      sourceProvider: provider,
      correlationLevel: corrLevel,
      summaryText: `Target DB lock contention observed: lock waits peak=${lockWaits ?? 0}, deadlocks=${deadlocks ?? 0}.`,
      details: { lockWaits, deadlocks, databaseRole: 'target_application_database' },
    });
    findings.push({
      findingUid: 'reg-db-lock-contention',
      findingType: 'regression',
      detectorName: 'databaseBottleneckDetector',
      algorithmVersion: ALGORITHM_VERSION,
      category: 'Database — Concurrency',
      severity: deadlocks >= 1 ? FINDING_SEVERITIES.CRITICAL : FINDING_SEVERITIES.MAJOR,
      title: deadlocks >= 1 ? `Database deadlocks detected (${round(deadlocks, 0)})` : `Elevated database lock waits (${round(lockWaits, 0)} peak)`,
      description: `Target PostgreSQL reported lock waits (${lockWaits ?? 0}) / deadlocks (${deadlocks ?? 0}) under load.`,
      metricName: deadlocks >= 1 ? 'db.deadlocks.count' : 'db.locks.waiting',
      endpointName: null,
      baselineValue: 0,
      observedValue: round(deadlocks >= 1 ? deadlocks : lockWaits, 2),
      absoluteDelta: round(deadlocks >= 1 ? deadlocks : lockWaits, 2),
      percentageDelta: null,
      thresholdValue: deadlocks >= 1 ? 0 : 3,
      unit: 'count',
      observationWindow,
      evidenceRefs: [evidenceUid],
      dataCoverage: 'available',
      confidenceLevel: conf,
      details: { lockWaits, deadlocks },
    });
  }

  // 4. Database CPU saturation
  const dbCpu = readAvail(telemetry, 'db.cpu.utilization', 'max');
  if (dbCpu !== null && dbCpu >= thresholds.cpuWarningPct) {
    const evidenceUid = registerEvidence({
      domain: 'database',
      evidenceType: 'db_cpu_saturation',
      classification: 'observed_fact',
      metricName: 'db.cpu.utilization',
      observedValue: round(dbCpu, 2),
      baselineValue: null,
      unit: '%',
      observationWindow,
      sourceProvider: provider,
      correlationLevel: corrLevel,
      summaryText: `Target database CPU utilization peaked at ${round(dbCpu, 2)}%.`,
    });
    findings.push({
      findingUid: 'reg-db-cpu-saturation',
      findingType: 'regression',
      detectorName: 'databaseBottleneckDetector',
      algorithmVersion: ALGORITHM_VERSION,
      category: 'Database — Compute',
      severity: dbCpu >= thresholds.cpuCriticalPct ? FINDING_SEVERITIES.CRITICAL : FINDING_SEVERITIES.WARNING,
      title: `Target database CPU saturation (${round(dbCpu, 1)}%)`,
      description: `Database server CPU utilization peaked at ${round(dbCpu, 2)}%.`,
      metricName: 'db.cpu.utilization',
      endpointName: null,
      baselineValue: null,
      observedValue: round(dbCpu, 2),
      absoluteDelta: round(dbCpu - thresholds.cpuWarningPct, 2),
      percentageDelta: null,
      thresholdValue: thresholds.cpuWarningPct,
      unit: '%',
      observationWindow,
      evidenceRefs: [evidenceUid],
      dataCoverage: 'available',
      confidenceLevel: conf,
      details: { databaseRole: 'target_application_database' },
    });
  }

  return findings;
}

module.exports = { detectDatabaseBottlenecks };
