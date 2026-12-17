/**
 * PEDP P6 — SLA & SLO Impact Analysis Service
 *
 * Integrates directly with P3 `perf_sla_profiles`.
 * Strict rules:
 *   - NEVER invents SLA targets when no SLA profile is configured.
 *   - NEVER claims production availability from a bounded synthetic load-test window.
 *   - Computes violation duration from time-series buckets and identifies affected endpoints.
 */

const { ALGORITHM_VERSION, FINDING_SEVERITIES } = require('./intelligencePolicy');
const { toFinite, round } = require('./statisticalAnalysisService');

function evaluateSlaImpact({
  run,
  slaProfile = null,
  telemetry = null,
  baselineRun = null,
  observationWindow,
  registerEvidence,
} = {}) {
  if (!slaProfile || !slaProfile.thresholds) {
    return {
      status: 'not_configured',
      profile: null,
      evaluatedTargets: [],
      violatedThresholds: [],
      affectedEndpoints: [],
      historicalComparison: null,
      slaFindings: [],
      disclaimer:
        'No P3 SLA profile is configured for this application/environment/scenario. PEDP does not invent arbitrary SLA targets.',
    };
  }

  const summary = run?.summary || null;
  if (!summary) {
    return {
      status: 'insufficient_data',
      profile: {
        profileKey: slaProfile.profileKey,
        name: slaProfile.name,
        version: slaProfile.version,
      },
      evaluatedTargets: [],
      violatedThresholds: [],
      affectedEndpoints: [],
      historicalComparison: null,
      slaFindings: [],
      disclaimer: 'Run lacks measured summary data required for SLA evaluation.',
    };
  }

  const th = slaProfile.thresholds;
  const series = Array.isArray(run?.timeSeries) ? run.timeSeries : [];
  const bucketSec = series.length >= 2 && run.elapsedSeconds ? Math.max(1, run.elapsedSeconds / series.length) : 10;

  const metricChecks = [
    {
      metric: 'p95ResponseTimeMs',
      label: 'P95 Response Time',
      operator: '<=',
      limit: toFinite(th.p95ResponseTimeMs),
      observed: toFinite(summary.p95ResponseTimeMs),
      baseline: toFinite(baselineRun?.summary?.p95ResponseTimeMs),
      unit: 'ms',
      seriesKey: 'p95ResponseTimeMs',
      endpointKey: 'p95Ms',
    },
    {
      metric: 'p99ResponseTimeMs',
      label: 'P99 Response Time',
      operator: '<=',
      limit: toFinite(th.p99ResponseTimeMs),
      observed: toFinite(summary.p99ResponseTimeMs),
      baseline: toFinite(baselineRun?.summary?.p99ResponseTimeMs),
      unit: 'ms',
      seriesKey: 'p99ResponseTimeMs',
      endpointKey: 'p99Ms',
    },
    {
      metric: 'avgResponseTimeMs',
      label: 'Average Response Time',
      operator: '<=',
      limit: toFinite(th.avgResponseTimeMs),
      observed: toFinite(summary.avgResponseTimeMs),
      baseline: toFinite(baselineRun?.summary?.avgResponseTimeMs),
      unit: 'ms',
      seriesKey: 'avgResponseTimeMs',
      endpointKey: 'avgMs',
    },
    {
      metric: 'errorRatePct',
      label: 'Error Rate',
      operator: '<=',
      limit: toFinite(th.maxErrorRatePct),
      observed: toFinite(summary.errorRatePct),
      baseline: toFinite(baselineRun?.summary?.errorRatePct),
      unit: '%',
      seriesKey: 'errorRatePct',
      endpointKey: 'errorPct',
    },
    {
      metric: 'throughputRps',
      label: 'Minimum Throughput',
      operator: '>=',
      limit: toFinite(th.minThroughputRps),
      observed: toFinite(summary.throughputRps),
      baseline: toFinite(baselineRun?.summary?.throughputRps),
      unit: 'req/s',
      seriesKey: 'throughputRps',
      endpointKey: null,
    },
    {
      metric: 'infra.cpu.utilization',
      label: 'CPU Utilization Limit',
      operator: '<=',
      limit: toFinite(th.cpuWarningPct),
      observed: toFinite(telemetry?.summary?.metricSummaries?.['infra.cpu.utilization']?.max),
      baseline: null,
      unit: '%',
      seriesKey: null,
      endpointKey: null,
      isResource: true,
    },
    {
      metric: 'infra.memory.utilization',
      label: 'Memory Utilization Limit',
      operator: '<=',
      limit: toFinite(th.memoryWarningPct),
      observed: toFinite(telemetry?.summary?.metricSummaries?.['infra.memory.utilization']?.max),
      baseline: null,
      unit: '%',
      seriesKey: null,
      endpointKey: null,
      isResource: true,
    },
    {
      metric: 'db.query.latency',
      label: 'Database Query Latency Limit',
      operator: '<=',
      limit: toFinite(th.dbQueryP95Ms),
      observed: toFinite(telemetry?.summary?.metricSummaries?.['db.query.latency']?.max),
      baseline: null,
      unit: 'ms',
      seriesKey: null,
      endpointKey: null,
      isResource: true,
    },
  ].filter((c) => c.limit !== null);

  const evaluatedTargets = [];
  const violatedThresholds = [];
  const affectedEndpointSet = new Set();
  const slaFindings = [];

  for (const chk of metricChecks) {
    if (chk.observed === null) {
      evaluatedTargets.push({
        metric: chk.metric,
        label: chk.label,
        operator: chk.operator,
        limit: chk.limit,
        observed: null,
        unit: chk.unit,
        status: 'not_measured',
        violationDurationSeconds: null,
      });
      continue;
    }

    const passed = chk.operator === '<=' ? chk.observed <= chk.limit : chk.observed >= chk.limit;
    const breachPct =
      passed || chk.limit === 0
        ? 0
        : round(
            (Math.abs(chk.observed - chk.limit) / Math.abs(chk.limit)) * 100,
            2
          );

    // Compute approximate violation duration across time-series buckets
    let violationDurationSeconds = 0;
    if (!passed && chk.seriesKey && series.length > 0) {
      const breachingBuckets = series.filter((pt) => {
        const v = toFinite(pt?.[chk.seriesKey]);
        if (v === null) return false;
        return chk.operator === '<=' ? v > chk.limit : v < chk.limit;
      }).length;
      violationDurationSeconds = Math.round(breachingBuckets * bucketSec);
    }

    // Identify violating endpoints for latency / error SLAs
    const epViolations = [];
    if (!passed && chk.endpointKey && summary.endpoints) {
      for (const [epName, ep] of Object.entries(summary.endpoints)) {
        if (epName.startsWith('TX_')) continue;
        const epVal = toFinite(ep?.[chk.endpointKey]);
        if (epVal !== null && epVal > chk.limit) {
          epViolations.push({ endpoint: epName, observed: epVal, limit: chk.limit });
          affectedEndpointSet.add(epName);
        }
      }
    }

    const severity = passed
      ? null
      : chk.isResource
        ? FINDING_SEVERITIES.WARNING
        : breachPct >= 50 || chk.metric === 'errorRatePct'
          ? FINDING_SEVERITIES.CRITICAL
          : FINDING_SEVERITIES.MAJOR;

    let evidenceUid = null;
    if (!passed) {
      evidenceUid = registerEvidence({
        domain: 'sla',
        evidenceType: 'sla_threshold_violation',
        classification: 'observed_fact',
        metricName: chk.metric,
        observedValue: chk.observed,
        baselineValue: chk.baseline,
        unit: chk.unit,
        observationWindow,
        sourceProvider: chk.isResource ? telemetry?.providerType || 'datadog' : 'jmeter',
        correlationLevel: 'exact',
        summaryText: `SLA target '${chk.label}' (${chk.operator} ${chk.limit} ${chk.unit}) violated: observed ${chk.observed} ${chk.unit} (${breachPct}% gap).`,
        details: { profileKey: slaProfile.profileKey, violationDurationSeconds, affectedEndpoints: epViolations },
      });

      const violation = {
        metric: chk.metric,
        label: chk.label,
        operator: chk.operator,
        limit: chk.limit,
        observed: chk.observed,
        baseline: chk.baseline,
        breachPct,
        unit: chk.unit,
        severity,
        violationDurationSeconds: violationDurationSeconds || null,
        affectedEndpoints: epViolations,
        evidenceRefs: [evidenceUid],
      };
      violatedThresholds.push(violation);

      slaFindings.push({
        findingUid: `sla-violation-${chk.metric.replace(/[^a-z0-9]+/gi, '-')}`,
        findingType: 'sla_violation',
        detectorName: 'slaImpactService',
        algorithmVersion: ALGORITHM_VERSION,
        category: 'SLA / SLO Compliance',
        severity,
        title: `SLA violated: ${chk.label} (${chk.observed} ${chk.unit} vs ${chk.operator} ${chk.limit} ${chk.unit})`,
        description: `Measured ${chk.label} (${chk.observed} ${chk.unit}) breached SLA profile '${slaProfile.name}' (${chk.operator} ${chk.limit} ${chk.unit}, gap ${breachPct}%).`,
        metricName: chk.metric,
        endpointName: epViolations[0]?.endpoint || null,
        baselineValue: chk.baseline,
        observedValue: chk.observed,
        absoluteDelta: round(chk.observed - chk.limit, 2),
        percentageDelta: breachPct,
        thresholdValue: chk.limit,
        unit: chk.unit,
        observationWindow,
        evidenceRefs: [evidenceUid],
        dataCoverage: 'available',
        confidenceLevel: 'high',
        details: { profileKey: slaProfile.profileKey, violationDurationSeconds, affectedEndpoints: epViolations },
      });
    }

    evaluatedTargets.push({
      metric: chk.metric,
      label: chk.label,
      operator: chk.operator,
      limit: chk.limit,
      observed: chk.observed,
      baseline: chk.baseline,
      unit: chk.unit,
      status: passed ? 'pass' : 'violated',
      breachPct,
      severity,
      violationDurationSeconds: passed ? 0 : violationDurationSeconds || null,
      evidenceRefs: evidenceUid ? [evidenceUid] : [],
    });
  }

  // Test-window request success indicator (strictly scoped to test window, never production availability)
  const testWindowSuccessRatePct =
    toFinite(summary.errorRatePct) !== null ? round(Math.max(0, 100 - Number(summary.errorRatePct)), 3) : null;

  const hasCriticalOrMajor = violatedThresholds.some(
    (v) => v.severity === FINDING_SEVERITIES.CRITICAL || v.severity === FINDING_SEVERITIES.MAJOR
  );
  const status = hasCriticalOrMajor
    ? 'violated'
    : violatedThresholds.length > 0
      ? 'warning'
      : 'compliant';

  return {
    status,
    profile: {
      profileKey: slaProfile.profileKey,
      name: slaProfile.name,
      version: slaProfile.version,
      scenario: slaProfile.scenario,
    },
    evaluatedTargets,
    violatedThresholds,
    affectedEndpoints: Array.from(affectedEndpointSet),
    testWindowSuccessRatePct,
    historicalComparison: baselineRun?.summary
      ? {
          baselineRunId: baselineRun.runId,
          baselineP95Ms: toFinite(baselineRun.summary.p95ResponseTimeMs),
          currentP95Ms: toFinite(summary.p95ResponseTimeMs),
          baselineErrorRatePct: toFinite(baselineRun.summary.errorRatePct),
          currentErrorRatePct: toFinite(summary.errorRatePct),
        }
      : null,
    slaFindings,
    disclaimer:
      'SLA/SLO evaluation reflects measured behavior within this bounded performance-test window only and does not constitute a measurement of live production availability.',
  };
}

module.exports = { evaluateSlaImpact };
