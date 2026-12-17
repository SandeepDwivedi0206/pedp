/**
 * PEDP P6 — Transparent Deterministic Performance Scoring Service
 *
 * Evaluates 8 explainable components (0–100):
 *   1. Latency                 (default weight 0.25)
 *   2. Error Rate              (default weight 0.20)
 *   3. Throughput              (default weight 0.12)
 *   4. Stability               (default weight 0.10)
 *   5. SLA Compliance          (default weight 0.13)
 *   6. Resource Utilization    (default weight 0.08)
 *   7. Database Health         (default weight 0.07)
 *   8. Runtime Health          (default weight 0.05)
 *
 * Strict integrity rules:
 *   - 100% deterministic, zero AI involvement.
 *   - Unavailable components are EXCLUDED from the denominator and reported explicitly
 *     in `unavailableComponents` & `dataCompletenessPct` — missing data NEVER inflates a score.
 *   - Every component exposes its exact underlying metric contributions.
 */

const { DEFAULT_SCORING_WEIGHTS, SCORING_FORMULA_VERSION } = require('./intelligencePolicy');
const { toFinite, round } = require('./statisticalAnalysisService');

function clampScore(v) {
  return Math.max(0, Math.min(100, round(v, 2)));
}

function gradeFromScore(score) {
  if (score === null || score === undefined) return 'N/A';
  if (score >= 90) return 'A';
  if (score >= 80) return 'B';
  if (score >= 70) return 'C';
  if (score >= 60) return 'D';
  return 'F';
}

function readTelMax(telemetry, metricName) {
  const m = telemetry?.summary?.metricSummaries?.[metricName];
  if (!m || m.availability !== 'available') return null;
  return toFinite(m.peak ?? m.max ?? m.avg);
}

function computePerformanceScore({
  run,
  baselineComparison = null,
  anomalyMetadata = null,
  slaImpact = null,
  telemetry = null,
  thresholds = {},
  weightsOverride = {},
} = {}) {
  const summary = run?.summary || null;
  const weights = { ...DEFAULT_SCORING_WEIGHTS, ...(weightsOverride || {}) };
  const componentScores = {};
  const metricContributions = [];
  const unavailableComponents = [];

  if (!summary) {
    return {
      overallScore: null,
      grade: 'N/A',
      scoringFormulaVersion: SCORING_FORMULA_VERSION,
      weights,
      componentScores: {},
      metricContributions: [],
      unavailableComponents: Object.keys(weights),
      dataCompletenessPct: 0,
      note: 'No measured summary available; score cannot be computed.',
    };
  }

  // 1. Latency Component (based on P95 & P99 vs target/baseline)
  const p95 = toFinite(summary.p95ResponseTimeMs);
  const p99 = toFinite(summary.p99ResponseTimeMs);
  const targetP95 = toFinite(thresholds.slaP95Ms) ?? 1000;
  if (p95 !== null) {
    let score = 100;
    if (p95 > targetP95) {
      const ratio = (p95 - targetP95) / targetP95;
      score -= Math.min(70, ratio * 50);
    }
    const p95RegPct = baselineComparison?.compatibility?.comparable
      ? toFinite(baselineComparison.metricDeltas?.p95ResponseTimeMs?.percentageDelta)
      : null;
    if (p95RegPct !== null && p95RegPct > 10) {
      score -= Math.min(40, (p95RegPct - 10) * 0.7);
    }
    if (p99 !== null && p99 > targetP95 * 2.5) {
      score -= 10;
    }
    componentScores.latency = clampScore(score);
    metricContributions.push({
      component: 'latency',
      score: componentScores.latency,
      weight: weights.latency,
      inputs: { p95ResponseTimeMs: p95, p99ResponseTimeMs: p99, targetP95Ms: targetP95, baselineDeltaPct: p95RegPct },
    });
  } else {
    unavailableComponents.push('latency');
  }

  // 2. Error Rate Component
  const errPct = toFinite(summary.errorRatePct);
  if (errPct !== null) {
    let score = 100;
    if (errPct > 0) {
      score -= Math.min(100, errPct * 12);
    }
    componentScores.errorRate = clampScore(score);
    metricContributions.push({
      component: 'errorRate',
      score: componentScores.errorRate,
      weight: weights.errorRate,
      inputs: { errorRatePct: errPct, errorCount: summary.errorCount ?? null },
    });
  } else {
    unavailableComponents.push('errorRate');
  }

  // 3. Throughput Component
  const rps = toFinite(summary.throughputRps);
  if (rps !== null) {
    let score = 100;
    const rpsDeltaPct = baselineComparison?.compatibility?.comparable
      ? toFinite(baselineComparison.metricDeltas?.throughputRps?.percentageDelta)
      : null;
    if (rpsDeltaPct !== null && rpsDeltaPct < -10) {
      score -= Math.min(70, (Math.abs(rpsDeltaPct) - 10) * 1.4);
    }
    const minRps = toFinite(thresholds.slaMinThroughputRps);
    if (minRps !== null && rps < minRps) {
      score -= Math.min(50, ((minRps - rps) / minRps) * 60);
    }
    componentScores.throughput = clampScore(score);
    metricContributions.push({
      component: 'throughput',
      score: componentScores.throughput,
      weight: weights.throughput,
      inputs: { throughputRps: rps, baselineDeltaPct: rpsDeltaPct, minTargetRps: minRps },
    });
  } else {
    unavailableComponents.push('throughput');
  }

  // 4. Stability Component (CV + change points + anomaly spikes)
  const cv = toFinite(anomalyMetadata?.throughputInstability?.coefficientOfVariation);
  if (cv !== null) {
    let score = 100;
    if (cv > 0.2) score -= Math.min(60, (cv - 0.2) * 120);
    const cpCount = Array.isArray(anomalyMetadata?.changePoints) ? anomalyMetadata.changePoints.length : 0;
    score -= Math.min(30, cpCount * 15);
    componentScores.stability = clampScore(score);
    metricContributions.push({
      component: 'stability',
      score: componentScores.stability,
      weight: weights.stability,
      inputs: { throughputCV: cv, changePointCount: cpCount },
    });
  } else {
    unavailableComponents.push('stability');
  }

  // 5. SLA Compliance Component (only when SLA profile is configured!)
  if (slaImpact && slaImpact.status !== 'not_configured' && slaImpact.status !== 'insufficient_data') {
    const evaluated = (slaImpact.evaluatedTargets || []).filter((t) => t.status !== 'not_measured');
    if (evaluated.length > 0) {
      const passed = evaluated.filter((t) => t.status === 'pass').length;
      const score = clampScore((passed / evaluated.length) * 100);
      componentScores.slaCompliance = score;
      metricContributions.push({
        component: 'slaCompliance',
        score,
        weight: weights.slaCompliance,
        inputs: { passedTargets: passed, totalTargets: evaluated.length, status: slaImpact.status },
      });
    } else {
      unavailableComponents.push('slaCompliance');
    }
  } else {
    unavailableComponents.push('slaCompliance');
  }

  // 6. Resource Utilization Component (CPU & Memory)
  const cpuPeak = readTelMax(telemetry, 'infra.cpu.utilization') ?? readTelMax(telemetry, 'infra.container.cpu');
  const memPeak = readTelMax(telemetry, 'infra.memory.utilization') ?? readTelMax(telemetry, 'infra.container.memory');
  if (cpuPeak !== null || memPeak !== null) {
    let score = 100;
    if (cpuPeak !== null && cpuPeak > 70) score -= Math.min(60, (cpuPeak - 70) * 2.0);
    if (memPeak !== null && memPeak > 75) score -= Math.min(40, (memPeak - 75) * 1.8);
    componentScores.resourceUtilization = clampScore(score);
    metricContributions.push({
      component: 'resourceUtilization',
      score: componentScores.resourceUtilization,
      weight: weights.resourceUtilization,
      inputs: { cpuPeakPct: cpuPeak, memoryPeakPct: memPeak },
    });
  } else {
    unavailableComponents.push('resourceUtilization');
  }

  // 7. Database Health Component
  const dbPool = readTelMax(telemetry, 'db.pool.utilization');
  const dbQuery = readTelMax(telemetry, 'db.query.latency');
  const dbLocks = readTelMax(telemetry, 'db.locks.waiting');
  if (dbPool !== null || dbQuery !== null || dbLocks !== null) {
    let score = 100;
    if (dbPool !== null && dbPool > 70) score -= Math.min(50, (dbPool - 70) * 1.8);
    if (dbQuery !== null && dbQuery > 150) score -= Math.min(45, ((dbQuery - 150) / 150) * 35);
    if (dbLocks !== null && dbLocks > 0) score -= Math.min(25, dbLocks * 4);
    componentScores.databaseHealth = clampScore(score);
    metricContributions.push({
      component: 'databaseHealth',
      score: componentScores.databaseHealth,
      weight: weights.databaseHealth,
      inputs: { dbPoolPeakPct: dbPool, dbQueryLatencyPeakMs: dbQuery, dbLockWaitsPeak: dbLocks },
    });
  } else {
    unavailableComponents.push('databaseHealth');
  }

  // 8. Runtime Health Component
  const elLag = readTelMax(telemetry, 'runtime.event_loop.lag');
  const gcDur = readTelMax(telemetry, 'runtime.gc.duration');
  if (elLag !== null || gcDur !== null) {
    let score = 100;
    if (elLag !== null && elLag > 50) score -= Math.min(60, ((elLag - 50) / 50) * 20);
    if (gcDur !== null && gcDur > 40) score -= Math.min(40, ((gcDur - 40) / 40) * 20);
    componentScores.runtimeHealth = clampScore(score);
    metricContributions.push({
      component: 'runtimeHealth',
      score: componentScores.runtimeHealth,
      weight: weights.runtimeHealth,
      inputs: { eventLoopLagPeakMs: elLag, gcDurationPeakMs: gcDur },
    });
  } else {
    unavailableComponents.push('runtimeHealth');
  }

  // Weighted mean strictly over AVAILABLE components (no inflation for missing domains)
  let weightedSum = 0;
  let availableWeightSum = 0;
  const totalConfiguredWeight = Object.values(weights).reduce((s, w) => s + Number(w || 0), 0) || 1;

  for (const contrib of metricContributions) {
    const w = Number(contrib.weight || 0);
    weightedSum += contrib.score * w;
    availableWeightSum += w;
  }

  const overallScore = availableWeightSum > 0 ? clampScore(weightedSum / availableWeightSum) : null;
  const dataCompletenessPct = round((availableWeightSum / totalConfiguredWeight) * 100, 1);

  return {
    overallScore,
    grade: gradeFromScore(overallScore),
    scoringFormulaVersion: SCORING_FORMULA_VERSION,
    weights,
    componentScores,
    metricContributions: metricContributions.map((c) => ({
      ...c,
      normalizedWeight: availableWeightSum > 0 ? round(c.weight / availableWeightSum, 4) : 0,
      weightedContribution: availableWeightSum > 0 ? round((c.score * c.weight) / availableWeightSum, 2) : 0,
    })),
    unavailableComponents,
    dataCompletenessPct,
    note:
      unavailableComponents.length > 0
        ? `Score reflects ${dataCompletenessPct}% of weighted components; unavailable domains [${unavailableComponents.join(', ')}] were excluded rather than assumed healthy.`
        : 'All 8 scoring domains were measured and included.',
  };
}

module.exports = {
  computePerformanceScore,
  gradeFromScore,
};
