/**
 * PEDP Automated Performance Analysis Engine (Module 7)
 *
 * Evaluates measured JMeter / dashboard load test results and available
 * infrastructure telemetry against configurable thresholds.
 *
 * Engineering Rigor Rules:
 *   - Never fabricates metrics; evaluates only directly measured values.
 *   - Distinguishes observed measurements from unverified root-cause hypotheses.
 *   - All thresholds are configurable (never hardcoded universal SLAs).
 */

const DEFAULT_THRESHOLDS = {
  p95ResponseTimeMs: Number(process.env.PEDP_THRESHOLD_P95_MS) || 1000,
  p99ResponseTimeMs: Number(process.env.PEDP_THRESHOLD_P99_MS) || 2000,
  avgResponseTimeMs: Number(process.env.PEDP_THRESHOLD_AVG_MS) || 500,
  errorRatePct: Number(process.env.PEDP_THRESHOLD_ERROR_PCT) || 1.0,
  cpuWarningPct: Number(process.env.PEDP_THRESHOLD_CPU_PCT) || 80,
  memoryWarningPct: Number(process.env.PEDP_THRESHOLD_MEM_PCT) || 85,
  dbQueryP95Ms: Number(process.env.PEDP_THRESHOLD_DB_P95_MS) || 250,
};

function mergeThresholds(overrides = {}) {
  const merged = { ...DEFAULT_THRESHOLDS };
  for (const key of Object.keys(DEFAULT_THRESHOLDS)) {
    if (overrides[key] !== undefined && overrides[key] !== '' && overrides[key] !== null) {
      const num = Number(overrides[key]);
      if (Number.isFinite(num) && num >= 0) {
        merged[key] = num;
      }
    }
  }
  return merged;
}

function round(val, digits = 2) {
  const num = Number(val);
  return Number.isFinite(num) ? Number(num.toFixed(digits)) : 0;
}

function analyzeTimeSeriesDegradation(timeSeries = []) {
  if (!Array.isArray(timeSeries) || timeSeries.length < 4) {
    return null;
  }

  const mid = Math.floor(timeSeries.length / 2);
  const firstHalf = timeSeries.slice(0, mid);
  const secondHalf = timeSeries.slice(mid);

  const avg = (arr, key) =>
    arr.length > 0 ? arr.reduce((sum, item) => sum + Number(item[key] || 0), 0) / arr.length : 0;

  const earlyRps = round(avg(firstHalf, 'throughputRps'));
  const lateRps = round(avg(secondHalf, 'throughputRps'));
  const earlyThreads = round(avg(firstHalf, 'activeThreads'));
  const lateThreads = round(avg(secondHalf, 'activeThreads'));
  const earlyErr = round(avg(firstHalf, 'errorRatePct'));
  const lateErr = round(avg(secondHalf, 'errorRatePct'));
  const earlyP95 = round(avg(firstHalf, 'p95ResponseTimeMs'));
  const lateP95 = round(avg(secondHalf, 'p95ResponseTimeMs'));

  return {
    earlyRps,
    lateRps,
    earlyThreads,
    lateThreads,
    earlyErr,
    lateErr,
    earlyP95,
    lateP95,
    throughputDroppedUnderHigherLoad:
      lateThreads > earlyThreads && earlyRps > 0 && lateRps < earlyRps * 0.85,
    errorRateEscalated: lateErr > earlyErr + 1.0,
    latencyDegradedOverTime: earlyP95 > 0 && lateP95 > earlyP95 * 1.5 && lateP95 > 100,
  };
}

const MAD_OUTLIER_THRESHOLD = 3.5; // Iglewicz & Hoaglin modified z-score cutoff
const MODIFIED_Z_SCALE = 0.6745;

// Overall metric names map to these keys when a requirement targets one endpoint.
const ENDPOINT_METRIC_ALIASES = {
  avgResponseTimeMs: 'avgMs',
  p90ResponseTimeMs: 'p90Ms',
  p95ResponseTimeMs: 'p95Ms',
  p99ResponseTimeMs: 'p99Ms',
  errorRatePct: 'errorPct',
  throughputRps: 'throughputRps',
};

const REQUIREMENT_OPERATORS = {
  '<=': (measured, target) => measured <= target,
  '>=': (measured, target) => measured >= target,
};

const LATENCY_METRICS = ['avgResponseTimeMs', 'p90ResponseTimeMs', 'p95ResponseTimeMs', 'p99ResponseTimeMs'];

/** Returns a finite number, or null for missing / non-numeric input (never coerces null to 0). */
function toFiniteOrNull(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function median(values) {
  const sorted = values
    .map(toFiniteOrNull)
    .filter((v) => v !== null)
    .sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Requirement compliance. Each requirement is judged against directly measured values only.
 * Missing metrics or endpoints yield NOT_MEASURED instead of a fabricated value.
 */
function evaluateRequirements(run, requirements = []) {
  const summary = run?.summary || null;
  const list = Array.isArray(requirements) ? requirements : [];

  return list.map((req, index) => {
    const id = String(req?.id || `REQ-${index + 1}`);
    const operator = req?.operator || '<=';
    const target = toFiniteOrNull(req?.target);
    const scope = req?.endpoint || 'overall';
    const metricKey = req?.endpoint ? ENDPOINT_METRIC_ALIASES[req.metric] || req.metric : req?.metric;
    const scopeData = req?.endpoint ? summary?.endpoints?.[req.endpoint] : summary;
    const measured = toFiniteOrNull(scopeData?.[metricKey]);

    const base = {
      id,
      description: req?.description || id,
      source: req?.source || null,
      scope,
      metric: req?.metric || null,
      operator,
      target,
      measured: null,
      gapPct: null,
      verdict: 'NOT_MEASURED',
    };

    if (measured === null || target === null || !REQUIREMENT_OPERATORS[operator]) {
      return base;
    }

    const pass = REQUIREMENT_OPERATORS[operator](measured, target);
    const violation = operator === '<=' ? measured - target : target - measured;
    return {
      ...base,
      measured: round(measured),
      gapPct: pass ? 0 : target === 0 ? null : round((violation / target) * 100),
      verdict: pass ? 'PASS' : 'FAIL',
    };
  });
}

const ALLOWED_REQUIREMENT_METRICS = [
  'avgResponseTimeMs',
  'p90ResponseTimeMs',
  'p95ResponseTimeMs',
  'p99ResponseTimeMs',
  'throughputRps',
  'errorRatePct',
];
const MAX_REQUIREMENTS = 50;

/**
 * Validates requirement input from the API (JSON string or array). Throws an Error with a
 * client-safe message on invalid input. Returns a normalized array when valid.
 */
function normalizeRequirements(input) {
  if (input === undefined || input === null || input === '') return [];

  let list = input;
  if (typeof input === 'string') {
    try {
      list = JSON.parse(input);
    } catch (_) {
      throw new Error('requirements must be a valid JSON array');
    }
  }
  if (!Array.isArray(list)) throw new Error('requirements must be a JSON array');
  if (list.length > MAX_REQUIREMENTS) {
    throw new Error(`requirements supports at most ${MAX_REQUIREMENTS} entries`);
  }

  return list.map((req, index) => {
    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      throw new Error(`requirements[${index}] must be an object`);
    }
    const id = String(req.id ?? `REQ-${index + 1}`).trim();
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(id)) {
      throw new Error(`requirements[${index}].id must be 1-64 characters: letters, digits, _ . -`);
    }
    if (!ALLOWED_REQUIREMENT_METRICS.includes(req.metric)) {
      throw new Error(`requirements[${index}].metric must be one of: ${ALLOWED_REQUIREMENT_METRICS.join(', ')}`);
    }
    const operator = req.operator ?? '<=';
    if (!REQUIREMENT_OPERATORS[operator]) {
      throw new Error(`requirements[${index}].operator must be '<=' or '>='`);
    }
    const target = toFiniteOrNull(req.target);
    if (target === null || target < 0) {
      throw new Error(`requirements[${index}].target must be a non-negative number`);
    }
    const endpoint = req.endpoint === undefined || req.endpoint === null ? null : String(req.endpoint);
    if (endpoint !== null && endpoint.length > 200) {
      throw new Error(`requirements[${index}].endpoint must be at most 200 characters`);
    }
    const description = req.description ? String(req.description).slice(0, 200) : null;
    const source = req.source ? String(req.source).slice(0, 500) : null;

    return { id, metric: req.metric, operator, target, endpoint, description, source };
  });
}

/**
 * Robust upward-outlier detection using the median absolute deviation (modified z-score).
 * Returns [] when MAD is 0, since there is no spread to judge against and any flag would be a false positive.
 */
function detectHighOutliers(values = [], threshold = MAD_OUTLIER_THRESHOLD) {
  const nums = values.map(toFiniteOrNull);
  const med = median(nums);
  if (med === null) return [];

  const mad = median(nums.filter((v) => v !== null).map((v) => Math.abs(v - med)));
  if (!mad) return [];

  const outliers = [];
  nums.forEach((v, index) => {
    if (v === null) return;
    const modifiedZ = (MODIFIED_Z_SCALE * (v - med)) / mad;
    if (modifiedZ > threshold) {
      outliers.push({ index, value: v, modifiedZ: round(modifiedZ) });
    }
  });
  return outliers;
}

function resolveBucketLabel(point) {
  if (!point || typeof point !== 'object') return null;
  if (point.bucket !== undefined && point.bucket !== null && point.bucket !== '') {
    return point.bucket;
  }
  if (point.timestamp !== undefined && point.timestamp !== null && point.timestamp !== '') {
    return point.timestamp;
  }
  if (point.offsetSec !== undefined && point.offsetSec !== null) {
    return `+${point.offsetSec}s`;
  }
  return null;
}

function detectLatencySpikes(timeSeries = [], metric = 'p95ResponseTimeMs') {
  const points = Array.isArray(timeSeries) ? timeSeries : [];
  const values = points.map((p) => p?.[metric]);
  const med = median(values);

  return detectHighOutliers(values).map((o) => ({
    bucket: resolveBucketLabel(points[o.index]),
    index: o.index,
    value: o.value,
    medianMs: round(med),
    modifiedZ: o.modifiedZ,
  }));
}

/**
 * Latency-based saturation knee. The early-stage median (first quarter of buckets) is the reference.
 * The knee is the first later bucket where the metric exceeds `factor` times that reference.
 * This is a statistical indicator of the load level where latency breaks, not proof of root cause.
 */
function detectSaturationKnee(timeSeries = [], { metric = 'p95ResponseTimeMs', factor = 2 } = {}) {
  const points = (Array.isArray(timeSeries) ? timeSeries : []).filter(
    (p) => toFiniteOrNull(p?.[metric]) !== null
  );
  if (points.length < 4) return null;

  const chunk = Math.max(1, Math.floor(points.length / 4));
  const baseline = median(points.slice(0, chunk).map((p) => p[metric]));
  if (!(baseline > 0)) return null;

  const idx = points.findIndex((p, i) => i >= chunk && Number(p[metric]) > factor * baseline);
  if (idx === -1) return null;

  const knee = points[idx];
  return {
    metric,
    kneeFactor: factor,
    baselineValueMs: round(baseline),
    kneeBucket: resolveBucketLabel(knee),
    activeThreadsAtKnee: knee.activeThreads ?? null,
    observedValueMs: round(knee[metric]),
    peakThroughputBeforeKneeRps: round(
      Math.max(...points.slice(0, idx).map((p) => Number(p.throughputRps || 0)))
    ),
  };
}

/**
 * Compares a run with a saved baseline. Regressions are only flagged when both runs use the same
 * scenario, because a stress run and a load run are not directly comparable.
 */
function compareWithBaseline(run, baselineRun, { tolerancePct = 10, errorTolerancePts = 0.5 } = {}) {
  const current = run?.summary || null;
  const baseline = baselineRun?.summary || null;
  if (!current || !baseline) return null;

  const comparable = run.scenario === baselineRun.scenario;
  const regressions = [];
  const deltas = {};

  for (const metric of [...LATENCY_METRICS, 'throughputRps']) {
    const before = toFiniteOrNull(baseline[metric]);
    const after = toFiniteOrNull(current[metric]);
    if (before === null || after === null || before === 0) continue;

    const changePct = ((after - before) / before) * 100;
    deltas[metric] = { baseline: before, current: after, changePct: round(changePct) };

    const regressed = metric === 'throughputRps' ? changePct < -tolerancePct : changePct > tolerancePct;
    if (regressed) {
      regressions.push({
        metric,
        baseline: before,
        current: after,
        changeText: `${changePct > 0 ? '+' : ''}${round(changePct)}%`,
      });
    }
  }

  const beforeErr = toFiniteOrNull(baseline.errorRatePct);
  const afterErr = toFiniteOrNull(current.errorRatePct);
  if (beforeErr !== null && afterErr !== null) {
    const deltaPts = afterErr - beforeErr;
    deltas.errorRatePct = { baseline: beforeErr, current: afterErr, changePts: round(deltaPts) };
    if (deltaPts > errorTolerancePts) {
      regressions.push({
        metric: 'errorRatePct',
        baseline: beforeErr,
        current: afterErr,
        changeText: `+${round(deltaPts)} pts`,
      });
    }
  }

  return {
    baselineRunId: baselineRun.runId ?? null,
    comparable,
    comparabilityNote: comparable
      ? null
      : `Scenario differs ('${run.scenario}' vs '${baselineRun.scenario}'); deltas are informational and no regressions are flagged.`,
    tolerancePct,
    errorTolerancePts,
    deltas,
    regressions: comparable ? regressions : [],
  };
}

function analyzePerformance({
  run,
  infraSnapshot = null,
  thresholds: rawThresholds = {},
  requirements = [],
  baselineRun = null,
  baselineTolerancePct = 10,
}) {
  const thresholds = mergeThresholds(rawThresholds);
  const summary = run?.summary || null;
  const timeSeries = Array.isArray(run?.timeSeries) ? run.timeSeries : [];
  const findings = [];
  const recommendations = new Set();

  if (!summary) {
    return {
      analyzedAt: new Date().toISOString(),
      dataSource: 'measured-analysis',
      verdict: 'INCOMPLETE',
      thresholds,
      metricsEvaluated: null,
      findings: [
        {
          id: 'no-summary',
          severity: 'warning',
          category: 'Data Availability',
          title: 'Measured summary not available for this execution',
          observedMeasurement: `Run status is '${run?.status || 'unknown'}' with no completed JTL summary.`,
          threshold: 'Completed execution summary required',
          evidenceType: 'measured-metric',
          hypothesis: null,
          recommendedVerification: 'Wait for the test run to complete or inspect jmeter.log for execution errors.',
        },
      ],
      recommendations: ['Execute a full JMeter scenario and re-run automated analysis on the completed results.'],
    };
  }

  // 1. Overall P95 Response Time
  if (toFiniteOrNull(summary.p95ResponseTimeMs) !== null && summary.p95ResponseTimeMs > thresholds.p95ResponseTimeMs) {
    findings.push({
      id: 'p95-threshold-exceeded',
      severity: 'critical',
      category: 'API Latency',
      title: 'Overall P95 response time exceeded configured threshold',
      observedMeasurement: `Measured P95 response time is ${summary.p95ResponseTimeMs} ms across ${summary.totalRequests} requests (Avg=${summary.avgResponseTimeMs} ms, P90=${summary.p90ResponseTimeMs} ms, P99=${summary.p99ResponseTimeMs} ms).`,
      threshold: `P95 <= ${thresholds.p95ResponseTimeMs} ms`,
      evidenceType: 'measured-metric',
      hypothesis:
        'Hypothesis (unverified root cause): Elevated P95 latency may be driven by slow database queries, missing indexes, connection pool queueing, or an active bottleneck simulation.',
      recommendedVerification:
        'Inspect Datadog APM distributed traces (pg spans vs Express middleware) and run EXPLAIN ANALYZE on the slowest endpoint queries.',
    });
    recommendations.add(
      'Profile the slowest API endpoints with Datadog APM traces and verify PostgreSQL index utilization via EXPLAIN ANALYZE.'
    );
  }

  // 2. Overall P99 Tail Latency
  if (toFiniteOrNull(summary.p99ResponseTimeMs) !== null && summary.p99ResponseTimeMs > thresholds.p99ResponseTimeMs) {
    findings.push({
      id: 'p99-tail-latency',
      severity: 'warning',
      category: 'Tail Latency',
      title: 'P99 tail latency exceeded configured threshold',
      observedMeasurement: `Measured P99 response time is ${summary.p99ResponseTimeMs} ms (Max=${summary.maxResponseTimeMs} ms).`,
      threshold: `P99 <= ${thresholds.p99ResponseTimeMs} ms`,
      evidenceType: 'measured-metric',
      hypothesis:
        'Hypothesis (unverified root cause): Tail latency spikes may correlate with periodic GC pauses, connection pool waits, or heavy financial aggregation queries.',
      recommendedVerification:
        'Correlate P99 timestamps in JTL time-series against PostgreSQL lock/wait metrics and Node.js runtime GC metrics.',
    });
    recommendations.add(
      'Investigate P99 tail outliers on heavy aggregation endpoints and consider short-TTL caching (Redis) for /api/reports/financial.'
    );
  }

  // 3. Error Rate Evaluation
  if (toFiniteOrNull(summary.errorRatePct) !== null && summary.errorRatePct > thresholds.errorRatePct) {
    findings.push({
      id: 'error-rate-exceeded',
      severity: 'critical',
      category: 'Reliability / Errors',
      title: 'Error rate exceeded configured threshold',
      observedMeasurement: `Measured error rate is ${summary.errorRatePct}% (${summary.errorCount} failed out of ${summary.totalRequests} total requests).`,
      threshold: `Error rate <= ${thresholds.errorRatePct}%`,
      evidenceType: 'measured-metric',
      hypothesis:
        'Hypothesis (unverified root cause): Elevated errors may indicate upstream HTTP 5xx fault injection, DB pool connection timeouts, or request validation failures under concurrency.',
      recommendedVerification:
        'Review HTTP status code distribution in /api/metrics and inspect failed sample assertions in results.jtl.',
    });
    recommendations.add(
      'Inspect failed HTTP status codes in results.jtl and verify database connection timeouts and retry/circuit-breaker settings.'
    );
  }

  // 4. Endpoint-Level Bottleneck Identification
  const httpEndpoints = Object.entries(summary.endpoints || {})
    .filter(([label]) => !label.startsWith('TX_'))
    .map(([label, ep]) => ({ endpoint: label, ...ep }))
    .sort((a, b) => b.p95Ms - a.p95Ms);

  const slowEndpoints = httpEndpoints.filter((ep) => ep.p95Ms > thresholds.p95ResponseTimeMs);
  for (const ep of slowEndpoints.slice(0, 3)) {
    findings.push({
      id: `slow-endpoint-${ep.endpoint.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      severity: 'critical',
      category: 'Endpoint Bottleneck',
      title: `Slow API identified: ${ep.endpoint}`,
      observedMeasurement: `Measured P95=${ep.p95Ms} ms, Avg=${ep.avgMs} ms, P99=${ep.p99Ms} ms across ${ep.samples} requests (${ep.throughputRps} req/s).`,
      threshold: `Endpoint P95 <= ${thresholds.p95ResponseTimeMs} ms`,
      evidenceType: 'measured-metric',
      hypothesis:
        'Hypothesis (unverified root cause): This endpoint may execute unindexed SQL queries, perform heavy multi-table aggregation, or experience synchronous CPU work.',
      recommendedVerification:
        `Filter Datadog APM traces by resource "${ep.endpoint}" to isolate SQL execution time vs application handler time.`,
    });
  }

  const failingEndpoints = httpEndpoints.filter((ep) => ep.errorPct > thresholds.errorRatePct);
  for (const ep of failingEndpoints.slice(0, 3)) {
    findings.push({
      id: `error-endpoint-${ep.endpoint.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      severity: 'critical',
      category: 'Endpoint Errors',
      title: `Elevated error rate on ${ep.endpoint}`,
      observedMeasurement: `Measured ${ep.errors} errors out of ${ep.samples} requests (${ep.errorPct}% error rate).`,
      threshold: `Endpoint error rate <= ${thresholds.errorRatePct}%`,
      evidenceType: 'measured-metric',
      hypothesis:
        'Hypothesis (unverified root cause): Endpoint failures may be triggered by database contention, payload validation conflicts, or simulated error injection.',
      recommendedVerification: `Inspect failureMessage column in results.jtl filtered to label "${ep.endpoint}".`,
    });
  }

  // 5. Time-Series Trend Analysis (Throughput drop / Error escalation under load)
  const trend = analyzeTimeSeriesDegradation(timeSeries);
  if (trend) {
    if (trend.throughputDroppedUnderHigherLoad) {
      findings.push({
        id: 'throughput-degradation',
        severity: 'warning',
        category: 'Scalability / Saturation',
        title: 'Throughput decreased while concurrent load increased',
        observedMeasurement: `Average throughput moved from ${trend.earlyRps} req/s (avg ${trend.earlyThreads} VUs) in the first half to ${trend.lateRps} req/s (avg ${trend.lateThreads} VUs) in the second half.`,
        threshold: 'Throughput should sustain or scale proportionally under higher concurrency',
        evidenceType: 'observed-correlation',
        hypothesis:
          'Hypothesis (unverified root cause): The system may have crossed its saturation knee due to database connection pool exhaustion, CPU throttling, or lock contention.',
        recommendedVerification:
          'Compare active virtual user ramp timestamps against DB pool waitingCount and container CPU throttling metrics.',
      });
      recommendations.add(
        'Evaluate concurrency saturation limits by tuning DB_POOL_MAX, adding indexes, or scaling backend replicas horizontally.'
      );
    }

    if (trend.errorRateEscalated) {
      findings.push({
        id: 'stress-error-escalation',
        severity: 'warning',
        category: 'Stress Stability',
        title: 'Error rate increased during later stages of the test',
        observedMeasurement: `Average bucket error rate rose from ${trend.earlyErr}% in the first half to ${trend.lateErr}% in the second half.`,
        threshold: 'Stable error rate across test stages',
        evidenceType: 'observed-correlation',
        hypothesis:
          'Hypothesis (unverified root cause): Progressive load increase or sustained duration may be exhausting connection pools or triggering backend timeouts.',
        recommendedVerification:
          'Identify the exact concurrency threshold where errors first appear in the JTL time-series and configure autoscaling ahead of that point.',
      });
    }

    if (trend.latencyDegradedOverTime) {
      findings.push({
        id: 'latency-drift',
        severity: 'warning',
        category: 'Endurance / Drift',
        title: 'Response time increased significantly over test duration',
        observedMeasurement: `Average bucket P95 latency rose from ${trend.earlyP95} ms in the first half to ${trend.lateP95} ms in the second half.`,
        threshold: 'P95 drift < 50% over test duration',
        evidenceType: 'observed-correlation',
        hypothesis:
          'Hypothesis (unverified root cause): Latency drift may indicate memory pressure, growing table bloat without VACUUM/ANALYZE, or connection leakage.',
        recommendedVerification:
          'Review Node.js heap trend and PostgreSQL active connection counts across the entire execution window.',
      });
    }
  }

  // 6. Infrastructure & Database Telemetry (only when actually available!)
  if (infraSnapshot) {
    const cpuPct = infraSnapshot.cpuPercent;
    const memPct = infraSnapshot.memoryUsedPercent;
    const dbP95 = infraSnapshot.dbP95QueryMs;
    const dbWaiting = infraSnapshot.dbPoolWaitingCount;

    if (typeof cpuPct === 'number' && cpuPct > thresholds.cpuWarningPct) {
      findings.push({
        id: 'high-cpu-utilization',
        severity: 'warning',
        category: 'Infrastructure — CPU',
        title: 'CPU utilization is approaching or exceeding capacity',
        observedMeasurement: `Measured process CPU utilization is ${cpuPct}%.`,
        threshold: `CPU warning <= ${thresholds.cpuWarningPct}%`,
        evidenceType: 'measured-metric',
        hypothesis:
          'Hypothesis (unverified root cause): CPU pressure may be caused by synchronous compute work, heavy JSON serialization, or high concurrent request volume.',
        recommendedVerification:
          'Capture Node.js CPU profile / Datadog Continuous Profiler flame graphs under equivalent load.',
      });
      recommendations.add(
        'Offload CPU-intensive tasks from the Node.js event loop and allocate additional vCPU limits or horizontal replicas.'
      );
    }

    if (typeof memPct === 'number' && memPct > thresholds.memoryWarningPct) {
      findings.push({
        id: 'high-memory-utilization',
        severity: 'warning',
        category: 'Infrastructure — Memory',
        title: 'Memory utilization exceeded warning threshold',
        observedMeasurement: `Measured container/host memory utilization is ${memPct}% (Node RSS=${infraSnapshot.rssMb ?? 'N/A'} MB, Heap Used=${infraSnapshot.heapUsedMb ?? 'N/A'} MB).`,
        threshold: `Memory warning <= ${thresholds.memoryWarningPct}%`,
        evidenceType: 'measured-metric',
        hypothesis:
          'Hypothesis (unverified root cause): High memory utilization may stem from unbounded in-memory caching, large payload buffers, or container memory limit sizing.',
        recommendedVerification:
          'Compare Node.js heapUsed growth during a 30-minute endurance test and verify container memory limits.',
      });
      recommendations.add(
        'Run Scenario E (30-minute Endurance Test) while monitoring heap growth and verify bounded cache/buffer sizes.'
      );
    }

    if (
      (typeof dbP95 === 'number' && dbP95 > thresholds.dbQueryP95Ms) ||
      (typeof dbWaiting === 'number' && dbWaiting > 0)
    ) {
      findings.push({
        id: 'database-bottleneck',
        severity: dbP95 > thresholds.p95ResponseTimeMs ? 'critical' : 'warning',
        category: 'Database Performance',
        title: 'Database query execution or pool queueing is a measured bottleneck',
        observedMeasurement: `Measured DB P95 query latency is ${dbP95 ?? 0} ms (Avg=${infraSnapshot.dbAvgQueryMs ?? 0} ms, Pool Waiting=${dbWaiting ?? 0}).`,
        threshold: `DB P95 <= ${thresholds.dbQueryP95Ms} ms and Pool Waiting == 0`,
        evidenceType: 'measured-metric',
        hypothesis:
          'Hypothesis (unverified root cause): Slow SQL queries may result from missing composite indexes, uncached financial aggregations, pool exhaustion, or controlled slow-DB simulation.',
        recommendedVerification:
          'Check /api/admin/optimizations for PostgreSQL index presence & EXPLAIN ANALYZE plan, and inspect Datadog APM PostgreSQL spans.',
      });
      recommendations.add(
        'Ensure all 8 PostgreSQL performance indexes are active, run ANALYZE, enable Financial Report caching, and verify DB_POOL_MAX sizing.'
      );
    }
  }

  // 7. Requirement compliance (only when requirements are supplied)
  const requirementVerdicts = evaluateRequirements(run, requirements);
  for (const rv of requirementVerdicts.filter((r) => r.verdict === 'FAIL')) {
    findings.push({
      id: `requirement-${rv.id.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      severity: 'critical',
      category: 'Requirement Compliance',
      title: `Requirement ${rv.id} not met: ${rv.description}`,
      observedMeasurement: `Measured ${rv.metric} for ${rv.scope} is ${rv.measured} (requirement ${rv.operator} ${rv.target}, gap ${rv.gapPct}%).${rv.source ? ` Source: "${rv.source}".` : ''}`,
      threshold: `${rv.metric} ${rv.operator} ${rv.target} (${rv.scope})`,
      evidenceType: 'measured-metric',
      hypothesis:
        'Hypothesis (unverified root cause): The breach is likely driven by the bottlenecks flagged in the related findings of this report.',
      recommendedVerification:
        'Confirm the requirement wording and scope with the owning team, then re-run the scenario and compare with the related endpoint findings.',
    });
  }

  // 8. Regression versus baseline (opt-in; same-scenario runs only)
  const baselineComparison = baselineRun
    ? compareWithBaseline(run, baselineRun, { tolerancePct: baselineTolerancePct })
    : null;
  if (baselineComparison?.regressions.length > 0) {
    const list = baselineComparison.regressions
      .map((r) => `${r.metric} ${r.baseline} -> ${r.current} (${r.changeText})`)
      .join('; ');
    findings.push({
      id: 'baseline-regression',
      severity: 'critical',
      category: 'Regression vs Baseline',
      title: `Performance regressed beyond ${baselineTolerancePct}% tolerance versus baseline ${baselineComparison.baselineRunId}`,
      observedMeasurement: `Measured changes versus baseline: ${list}.`,
      threshold: `No metric worse than ${baselineTolerancePct}% (error rate: +${baselineComparison.errorTolerancePts} pts) versus baseline`,
      evidenceType: 'observed-correlation',
      hypothesis:
        'Hypothesis (unverified root cause): A recent code, configuration, or data change may have introduced the regression.',
      recommendedVerification:
        'Compare the git revision and run configuration of both runs, then re-run the scenario to confirm the regression is reproducible.',
    });
    recommendations.add(
      'Review code and configuration changes made since the baseline run before promoting this build.'
    );
  }

  // 9. Saturation knee (latency breaks as concurrency grows)
  const saturationKnee = detectSaturationKnee(timeSeries);
  if (saturationKnee) {
    findings.push({
      id: 'saturation-knee',
      severity: 'warning',
      category: 'Scalability / Saturation',
      title: 'Latency saturation knee detected as concurrency increased',
      observedMeasurement: `${saturationKnee.metric} reached ${saturationKnee.observedValueMs} ms at bucket ${saturationKnee.kneeBucket ?? 'N/A'} (${saturationKnee.activeThreadsAtKnee ?? 'N/A'} active VUs), above ${saturationKnee.kneeFactor}x the early-stage median of ${saturationKnee.baselineValueMs} ms. Peak throughput before the knee was ${saturationKnee.peakThroughputBeforeKneeRps} req/s.`,
      threshold: `${saturationKnee.metric} stays within ${saturationKnee.kneeFactor}x of the early-stage median`,
      evidenceType: 'observed-correlation',
      hypothesis:
        'Hypothesis (unverified root cause): Capacity may be limited by DB connection pool size, CPU saturation, or lock contention beyond this concurrency level.',
      recommendedVerification:
        'Re-run the stress scenario in smaller steps around the reported VU count and correlate with DB pool waiting and CPU metrics.',
    });
    recommendations.add(
      `Treat the reported knee (~${saturationKnee.activeThreadsAtKnee ?? 'N/A'} VUs) as the current capacity ceiling for scaling decisions until it is re-verified.`
    );
  }

  // 10. Robust latency spikes (individual buckets far above typical latency)
  const spikes = detectLatencySpikes(timeSeries);
  if (spikes.length > 0) {
    const shown = spikes
      .slice(0, 3)
      .map((s) => `bucket ${s.bucket ?? 'N/A'} at ${s.value} ms`)
      .join(', ');
    findings.push({
      id: 'latency-spikes',
      severity: 'warning',
      category: 'Tail Latency / Spikes',
      title: `${spikes.length} latency spike bucket(s) detected`,
      observedMeasurement: `Robust outlier test (modified z > ${MAD_OUTLIER_THRESHOLD}) flagged ${spikes.length} bucket(s) against a median p95 of ${spikes[0].medianMs} ms: ${shown}.`,
      threshold: `No bucket with modified z-score above ${MAD_OUTLIER_THRESHOLD}`,
      evidenceType: 'observed-correlation',
      hypothesis:
        'Hypothesis (unverified root cause): Spikes may reflect GC pauses, database maintenance (VACUUM or checkpoints), or transient connection pool queueing.',
      recommendedVerification:
        'Align the spike timestamps with Datadog container, Node.js GC, and PostgreSQL activity for the same window.',
    });
  }

  // Healthy pass finding when zero threshold breaches occurred
  if (findings.length === 0) {
    findings.push({
      id: 'all-thresholds-passed',
      severity: 'pass',
      category: 'Overall Performance',
      title: 'All evaluated metrics remained within configured performance thresholds',
      observedMeasurement: `Total Requests=${summary.totalRequests}, Avg=${summary.avgResponseTimeMs} ms, P95=${summary.p95ResponseTimeMs} ms, P99=${summary.p99ResponseTimeMs} ms, Throughput=${summary.throughputRps} req/s, Error Rate=${summary.errorRatePct}%.`,
      threshold: `P95 <= ${thresholds.p95ResponseTimeMs} ms, Error Rate <= ${thresholds.errorRatePct}%`,
      evidenceType: 'measured-metric',
      hypothesis: null,
      recommendedVerification:
        'Record this run as an approved baseline for future before-and-after optimization or regression comparisons.',
    });
    recommendations.add(
      'Archive this execution as a reference baseline and schedule periodic regression runs in CI/CD.'
    );
  }

  if (recommendations.size === 0) {
    recommendations.add(
      'Review per-endpoint P95/P99 metrics and verify Datadog APM traces before promoting changes.'
    );
  }

  const hasCritical = findings.some((f) => f.severity === 'critical');
  const hasWarning = findings.some((f) => f.severity === 'warning');
  const verdict = hasCritical ? 'FAIL' : hasWarning ? 'WARN' : 'PASS';

  const peakThreads = timeSeries.length
    ? Math.max(...timeSeries.map((pt) => Number(pt.activeThreads || 0)))
    : run?.config?.users ?? null;

  return {
    analyzedAt: new Date().toISOString(),
    dataSource: 'measured-analysis',
    verdict,
    thresholds,
    requirementVerdicts,
    baselineComparison,
    saturationKnee,
    metricsEvaluated: {
      totalRequests: summary.totalRequests,
      peakConcurrentUsers: peakThreads,
      avgResponseTimeMs: summary.avgResponseTimeMs,
      p90ResponseTimeMs: summary.p90ResponseTimeMs,
      p95ResponseTimeMs: summary.p95ResponseTimeMs,
      p99ResponseTimeMs: summary.p99ResponseTimeMs,
      throughputRps: summary.throughputRps,
      errorRatePct: summary.errorRatePct,
      errorCount: summary.errorCount,
      slowestEndpoint: httpEndpoints[0] || null,
      trend,
    },
    findings,
    recommendations: Array.from(recommendations),
  };
}

module.exports = {
  DEFAULT_THRESHOLDS,
  mergeThresholds,
  analyzeTimeSeriesDegradation,
  evaluateRequirements,
  normalizeRequirements,
  compareWithBaseline,
  detectSaturationKnee,
  detectHighOutliers,
  detectLatencySpikes,
  analyzePerformance,
};
