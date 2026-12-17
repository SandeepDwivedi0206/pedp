/**
 * Unit tests for Module 7 (Automated Analysis Engine) & Module 8 (Executive Report Generator)
 * Run: node analysis/test-analysis.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  analyzePerformance,
  DEFAULT_THRESHOLDS,
  evaluateRequirements,
  normalizeRequirements,
  compareWithBaseline,
  detectSaturationKnee,
  detectHighOutliers,
  detectLatencySpikes,
} = require('./analyzer');
const {
  buildReportModel,
  renderHtmlReport,
  renderCsvReport,
  generateAllReports,
} = require('./reportGenerator');

function runTest(name, fn) {
  try {
    fn();
    // eslint-disable-next-line no-console
    console.log(`  PASS  ${name}`);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`  FAIL  ${name}: ${err.message}`);
    process.exitCode = 1;
  }
}

const healthyRun = {
  runId: '20261211-100000-load-test',
  scenario: 'load',
  testType: 'load',
  status: 'completed',
  target: 'http://backend:3001',
  startedAt: '2026-12-11T10:00:00.000Z',
  endedAt: '2026-12-11T10:01:00.000Z',
  elapsedSeconds: 60,
  dataSource: 'measured-jmeter-jtl',
  summary: {
    totalRequests: 4000,
    errorCount: 0,
    errorRatePct: 0,
    avgResponseTimeMs: 14.5,
    minResponseTimeMs: 3,
    maxResponseTimeMs: 120,
    p90ResponseTimeMs: 24,
    p95ResponseTimeMs: 32,
    p99ResponseTimeMs: 55,
    throughputRps: 66.7,
    endpoints: {
      'GET /api/claims': {
        samples: 2000,
        errors: 0,
        errorPct: 0,
        avgMs: 12,
        minMs: 3,
        maxMs: 80,
        p90Ms: 20,
        p95Ms: 26,
        p99Ms: 40,
        throughputRps: 33.3,
      },
      'GET /api/reports/financial': {
        samples: 2000,
        errors: 0,
        errorPct: 0,
        avgMs: 17,
        minMs: 5,
        maxMs: 120,
        p90Ms: 28,
        p95Ms: 36,
        p99Ms: 65,
        throughputRps: 33.3,
      },
    },
  },
  timeSeries: [
    { bucket: '10:00:00', activeThreads: 25, throughputRps: 70, p95ResponseTimeMs: 28, errorRatePct: 0 },
    { bucket: '10:00:10', activeThreads: 25, throughputRps: 69, p95ResponseTimeMs: 29, errorRatePct: 0 },
    { bucket: '10:00:20', activeThreads: 25, throughputRps: 68, p95ResponseTimeMs: 30, errorRatePct: 0 },
    { bucket: '10:00:30', activeThreads: 25, throughputRps: 67, p95ResponseTimeMs: 31, errorRatePct: 0 },
  ],
};

const degradedRun = {
  runId: '20261211-100500-stress-test',
  scenario: 'stress',
  testType: 'stress',
  status: 'completed',
  target: 'http://backend:3001',
  startedAt: '2026-12-11T10:05:00.000Z',
  endedAt: '2026-12-11T10:06:00.000Z',
  elapsedSeconds: 60,
  dataSource: 'measured-jmeter-jtl',
  summary: {
    totalRequests: 1500,
    errorCount: 90,
    errorRatePct: 6.0,
    avgResponseTimeMs: 780,
    minResponseTimeMs: 12,
    maxResponseTimeMs: 3200,
    p90ResponseTimeMs: 1180,
    p95ResponseTimeMs: 1450,
    p99ResponseTimeMs: 2850,
    throughputRps: 25.0,
    endpoints: {
      'GET /api/claims': {
        samples: 750,
        errors: 10,
        errorPct: 1.33,
        avgMs: 220,
        minMs: 12,
        maxMs: 800,
        p90Ms: 350,
        p95Ms: 410,
        p99Ms: 600,
        throughputRps: 12.5,
      },
      'GET /api/reports/financial': {
        samples: 750,
        errors: 80,
        errorPct: 10.67,
        avgMs: 1340,
        minMs: 45,
        maxMs: 3200,
        p90Ms: 1950,
        p95Ms: 2150,
        p99Ms: 3100,
        throughputRps: 12.5,
      },
    },
  },
  timeSeries: [
    { bucket: '10:05:00', activeThreads: 50, throughputRps: 50, p95ResponseTimeMs: 600, errorRatePct: 0.5 },
    { bucket: '10:05:10', activeThreads: 100, throughputRps: 48, p95ResponseTimeMs: 850, errorRatePct: 1.0 },
    { bucket: '10:05:20', activeThreads: 150, throughputRps: 27.5, p95ResponseTimeMs: 1400, errorRatePct: 7.5 },
    { bucket: '10:05:30', activeThreads: 200, throughputRps: 22.5, p95ResponseTimeMs: 1900, errorRatePct: 12.0 },
  ],
};

// eslint-disable-next-line no-console
console.log('Running PEDP Analysis & Executive Reporting Tests...');

runTest('PASS verdict when all measured telemetry is within default thresholds', () => {
  const result = analyzePerformance({
    run: healthyRun,
    infraSnapshot: {
      cpuPercent: 18,
      memoryUsedPercent: 42,
      dbAvgQueryMs: 4,
      dbP95QueryMs: 12,
      dbPoolWaitingCount: 0,
    },
  });
  assert.strictEqual(result.verdict, 'PASS');
  assert.strictEqual(result.findings.length, 1);
  assert.strictEqual(result.findings[0].id, 'all-thresholds-passed');
  assert.strictEqual(result.thresholds.p95ResponseTimeMs, DEFAULT_THRESHOLDS.p95ResponseTimeMs);
});

runTest('FAIL verdict on degraded run detects P95, P99, error spike, throughput drop, error escalation, infra & slow endpoint', () => {
  const result = analyzePerformance({
    run: degradedRun,
    infraSnapshot: {
      cpuPercent: 88,
      memoryUsedPercent: 90,
      dbAvgQueryMs: 210,
      dbP95QueryMs: 450,
      dbPoolWaitingCount: 4,
    },
  });

  assert.strictEqual(result.verdict, 'FAIL');
  const ids = result.findings.map((f) => f.id);
  assert.ok(ids.includes('p95-threshold-exceeded'), 'should detect P95 breach');
  assert.ok(ids.includes('p99-tail-latency'), 'should detect P99 breach');
  assert.ok(ids.includes('error-rate-exceeded'), 'should detect error rate breach');
  assert.ok(ids.includes('throughput-degradation'), 'should detect throughput degradation');
  assert.ok(ids.includes('stress-error-escalation'), 'should detect error escalation');
  assert.ok(ids.includes('high-cpu-utilization'), 'should detect CPU pressure');
  assert.ok(ids.includes('high-memory-utilization'), 'should detect memory pressure');
  assert.ok(ids.includes('database-bottleneck'), 'should detect DB latency/pool pressure');
  assert.ok(
    ids.some((id) => id.startsWith('slow-endpoint-')),
    'should flag slow endpoint outlier'
  );

  // Verify every non-pass finding strictly separates measured observations from labeled hypotheses
  result.findings.forEach((f) => {
    assert.ok(f.observedMeasurement && f.observedMeasurement.length > 10);
    assert.ok(
      f.hypothesis.startsWith('Hypothesis (unverified root cause):'),
      `Hypothesis must be explicitly labeled, got: ${f.hypothesis}`
    );
  });
  assert.ok(result.recommendations.length >= 3);
});

runTest('Configurable thresholds override defaults cleanly', () => {
  const strict = analyzePerformance({
    run: healthyRun,
    thresholds: { p95ResponseTimeMs: 20 },
  });
  assert.strictEqual(strict.verdict, 'FAIL');
  assert.ok(strict.findings.some((f) => f.id === 'p95-threshold-exceeded'));
});

runTest('HTML, JSON, and CSV reports generate cleanly with all 14 executive sections & disk persistence', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pedp-reports-test-'));
  try {
    const comparison = {
      baseline: { runId: degradedRun.runId, scenario: degradedRun.scenario, summary: degradedRun.summary },
      candidate: { runId: healthyRun.runId, scenario: healthyRun.scenario, summary: healthyRun.summary },
      deltas: {
        avgResponseTimeMs: { before: 780, after: 14.5, diff: -765.5, percentChange: -98.14 },
        p90ResponseTimeMs: { before: 1180, after: 24, diff: -1156, percentChange: -97.97 },
        p95ResponseTimeMs: { before: 1450, after: 32, diff: -1418, percentChange: -97.79 },
        p99ResponseTimeMs: { before: 2850, after: 55, diff: -2795, percentChange: -98.07 },
        throughputRps: { before: 25, after: 66.7, diff: 41.7, percentChange: 166.8 },
        errorRatePct: { before: 6.0, after: 0, diff: -6.0, percentChange: -100 },
        totalRequests: { before: 1500, after: 4000, diff: 2500, percentChange: 166.67 },
      },
    };

    const generated = generateAllReports({
      run: healthyRun,
      comparison,
      outputDir: tmpDir,
    });

    // Check all 14 required executive sections are present in HTML
    const requiredHeadings = [
      '1. Test Objective',
      '2. Test Environment',
      '3. Workload Configuration',
      '4. Total Requests',
      '5. Concurrent Users',
      '6. Avg Response Time',
      '7a. P90 Latency',
      '7b. P95 Latency',
      '7c. P99 Latency',
      '8. Throughput',
      '9. Error Rate',
      '10. API-Wise Performance',
      '11. Infrastructure Utilization',
      '12. Automated Bottleneck Findings',
      '13. Before-and-After Performance Comparison',
      '14. Recommendations',
    ];
    requiredHeadings.forEach((heading) => {
      assert.ok(generated.html.includes(heading), `HTML report missing heading: ${heading}`);
    });
    assert.ok(generated.html.includes('VERDICT: PASS'));

    // Check JSON validity
    const parsedJson = JSON.parse(generated.json);
    assert.strictEqual(parsedJson.reportVersion, '1.0.0');
    assert.strictEqual(parsedJson.verdict, 'PASS');
    assert.ok(parsedJson.sections.beforeAfterComparison);

    // Check CSV structure
    const csvLines = generated.csv.trim().split('\n');
    assert.ok(csvLines.length >= 4);
    assert.ok(csvLines[0].includes('RunId,Scenario,Verdict,Endpoint'));
    assert.ok(generated.csv.includes('ComparisonMetric,BaselineRun,CandidateRun'));

    // Check files persisted
    assert.ok(fs.existsSync(path.join(tmpDir, 'executive-report.html')));
    assert.ok(fs.existsSync(path.join(tmpDir, 'performance-summary.json')));
    assert.ok(fs.existsSync(path.join(tmpDir, 'endpoint-metrics.csv')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

runTest('Standalone model/render helpers return valid output', () => {
  const analysis = analyzePerformance({ run: healthyRun });
  const model = buildReportModel({ run: healthyRun, analysis });
  assert.ok(renderHtmlReport(model).startsWith('<!doctype html>'));
  assert.ok(renderCsvReport(model).includes('TOTAL'));
});

runTest('Requirement verdicts: PASS, FAIL (overall & per-endpoint), NOT_MEASURED for missing data', () => {
  const verdicts = evaluateRequirements(healthyRun, [
    { id: 'REQ-01', description: 'Overall P95 under 1s', source: 'SLA section 3.2', metric: 'p95ResponseTimeMs', target: 1000 },
    { id: 'REQ-02', description: 'Financial report P95 under 30ms', metric: 'p95ResponseTimeMs', endpoint: 'GET /api/reports/financial', target: 30 },
    { id: 'REQ-03', description: 'Endpoint not in run', metric: 'p99ResponseTimeMs', endpoint: 'GET /api/missing', target: 100 },
    { id: 'REQ-04', description: 'Minimum throughput', metric: 'throughputRps', operator: '>=', target: 100 },
  ]);
  const byId = Object.fromEntries(verdicts.map((v) => [v.id, v]));
  assert.strictEqual(byId['REQ-01'].verdict, 'PASS');
  assert.strictEqual(byId['REQ-02'].verdict, 'FAIL');
  assert.strictEqual(byId['REQ-02'].measured, 36);
  assert.strictEqual(byId['REQ-02'].gapPct, 20);
  assert.strictEqual(byId['REQ-03'].verdict, 'NOT_MEASURED');
  assert.strictEqual(byId['REQ-03'].measured, null);
  assert.strictEqual(byId['REQ-04'].verdict, 'FAIL');

  const result = analyzePerformance({
    run: healthyRun,
    requirements: [{ id: 'REQ-02', metric: 'p95ResponseTimeMs', endpoint: 'GET /api/reports/financial', target: 30 }],
  });
  assert.strictEqual(result.verdict, 'FAIL');
  assert.ok(result.findings.some((f) => f.id === 'requirement-req-02'));
});

runTest('Baseline regression flagged beyond tolerance; identical or cross-scenario runs handled correctly', () => {
  const candidate = { ...degradedRun, scenario: healthyRun.scenario };
  const result = analyzePerformance({ run: candidate, baselineRun: healthyRun });
  assert.strictEqual(result.baselineComparison.comparable, true);
  const metrics = result.baselineComparison.regressions.map((r) => r.metric);
  assert.ok(metrics.includes('p95ResponseTimeMs'));
  assert.ok(metrics.includes('throughputRps'));
  assert.ok(metrics.includes('errorRatePct'));
  assert.ok(result.findings.some((f) => f.id === 'baseline-regression'));

  const same = analyzePerformance({ run: healthyRun, baselineRun: healthyRun });
  assert.strictEqual(same.baselineComparison.regressions.length, 0);
  assert.strictEqual(same.verdict, 'PASS');

  const crossScenario = compareWithBaseline(degradedRun, healthyRun);
  assert.strictEqual(crossScenario.comparable, false);
  assert.strictEqual(crossScenario.regressions.length, 0);
  assert.ok(crossScenario.comparabilityNote);
});

runTest('Saturation knee and robust latency spike detection', () => {
  const knee = detectSaturationKnee(degradedRun.timeSeries);
  assert.ok(knee, 'degraded run should show a saturation knee');
  assert.strictEqual(knee.activeThreadsAtKnee, 150);
  assert.strictEqual(knee.kneeBucket, '10:05:20');
  assert.strictEqual(detectSaturationKnee(healthyRun.timeSeries), null);

  const spikeSeries = [30, 31, 29, 30, 32, 500, 31, 30].map((p95, i) => ({
    bucket: `t${i}`,
    activeThreads: 10 * (i + 1),
    throughputRps: 50,
    p95ResponseTimeMs: p95,
    errorRatePct: 0,
  }));
  const spikes = detectLatencySpikes(spikeSeries);
  assert.strictEqual(spikes.length, 1);
  assert.strictEqual(spikes[0].bucket, 't5');

  // MAD of zero means no spread to judge against: must not flag anything.
  assert.deepStrictEqual(detectHighOutliers([10, 10, 10, 10, 50]), []);

  const analysis = analyzePerformance({ run: { ...healthyRun, timeSeries: spikeSeries } });
  assert.ok(analysis.findings.some((f) => f.id === 'latency-spikes'));
  analysis.findings.forEach((f) => {
    assert.ok(f.hypothesis === null || f.hypothesis.startsWith('Hypothesis (unverified root cause):'));
  });
});

runTest('normalizeRequirements accepts valid JSON and rejects malformed input', () => {
  const ok = normalizeRequirements('[{"id":"REQ-01","metric":"p95ResponseTimeMs","target":1000}]');
  assert.strictEqual(ok.length, 1);
  assert.strictEqual(ok[0].operator, '<=');
  assert.strictEqual(ok[0].endpoint, null);
  assert.deepStrictEqual(normalizeRequirements(undefined), []);

  const bad = [
    'not-json',
    '{"id":"x"}',
    '[{"id":"REQ 1","metric":"p95ResponseTimeMs","target":1}]',
    '[{"id":"REQ-01","metric":"__proto__","target":1}]',
    '[{"id":"REQ-01","metric":"p95ResponseTimeMs","target":-5}]',
    '[{"id":"REQ-01","metric":"p95ResponseTimeMs","target":10,"operator":"=="}]',
    '[{"id":"REQ-01","metric":"p95ResponseTimeMs","target":"abc"}]',
  ];
  for (const input of bad) {
    assert.throws(() => normalizeRequirements(input), Error, `should reject: ${input}`);
  }
  const tooMany = JSON.stringify(
    Array.from({ length: 51 }, (_, i) => ({ id: `R-${i}`, metric: 'p95ResponseTimeMs', target: 1 }))
  );
  assert.throws(() => normalizeRequirements(tooMany));
});

runTest('Executive report renders requirement table, regression check, and CSV requirement block', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pedp-req-test-'));
  try {
    const candidate = { ...degradedRun, scenario: healthyRun.scenario };
    const generated = generateAllReports({
      run: candidate,
      baselineRun: healthyRun,
      requirements: normalizeRequirements([
        { id: 'REQ-01', description: 'Overall P95 under 1s', source: 'SLA 3.2', metric: 'p95ResponseTimeMs', target: 1000 },
        { id: 'REQ-02', metric: 'throughputRps', operator: '>=', target: 100 },
      ]),
      outputDir: tmpDir,
    });

    assert.ok(generated.html.includes('Requirement compliance'));
    assert.ok(generated.html.includes('REQ-01'));
    assert.ok(generated.html.includes('Source: SLA 3.2'));
    assert.ok(generated.html.includes('Regression check'));
    assert.ok(generated.html.includes('p95ResponseTimeMs'));

    const parsed = JSON.parse(generated.json);
    assert.strictEqual(parsed.sections.requirementVerdicts.length, 2);
    assert.strictEqual(parsed.sections.requirementVerdicts[0].verdict, 'FAIL');
    assert.ok(parsed.sections.baselineRegression.regressions.length > 0);
    assert.ok(generated.csv.includes('RequirementId,Description,Scope,Metric,Operator,Target,Measured,GapPct,Verdict'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

if (process.exitCode && process.exitCode !== 0) {
  process.exit(process.exitCode);
}
// eslint-disable-next-line no-console
console.log('All Analysis & Executive Reporting tests passed!');
