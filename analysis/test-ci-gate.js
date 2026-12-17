/**
 * Tests for the CI performance gate (analysis/ci-gate.js).
 * Run: node analysis/test-ci-gate.js
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { EXIT, parseArgs, resolveConfig, buildGateSummary, renderGateMarkdown, runGate } = require('./ci-gate');

const healthyRun = {
  runId: 'load-20261217-100000-aaaaaa',
  scenario: 'load',
  status: 'completed',
  summary: {
    totalRequests: 4000,
    errorCount: 0,
    errorRatePct: 0,
    avgResponseTimeMs: 14.5,
    maxResponseTimeMs: 120,
    p90ResponseTimeMs: 24,
    p95ResponseTimeMs: 32,
    p99ResponseTimeMs: 55,
    throughputRps: 66.7,
    endpoints: {
      'GET /api/claims': { samples: 2000, errors: 0, errorPct: 0, avgMs: 12, p90Ms: 20, p95Ms: 26, p99Ms: 40, throughputRps: 33.3 },
    },
  },
  timeSeries: [
    { bucket: 'a', activeThreads: 25, throughputRps: 70, p95ResponseTimeMs: 28, errorRatePct: 0 },
    { bucket: 'b', activeThreads: 25, throughputRps: 69, p95ResponseTimeMs: 29, errorRatePct: 0 },
    { bucket: 'c', activeThreads: 25, throughputRps: 68, p95ResponseTimeMs: 30, errorRatePct: 0 },
    { bucket: 'd', activeThreads: 25, throughputRps: 67, p95ResponseTimeMs: 31, errorRatePct: 0 },
  ],
};

const failingRun = {
  ...healthyRun,
  runId: 'load-20261217-110000-bbbbbb',
  summary: { ...healthyRun.summary, p95ResponseTimeMs: 1450, p99ResponseTimeMs: 2850, errorRatePct: 6, errorCount: 90, totalRequests: 1500 },
};

const requirements = [{ id: 'REQ-01', description: 'Overall P95 under 1s', metric: 'p95ResponseTimeMs', target: 1000 }];

let failures = 0;
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => console.log(`  PASS  ${name}`))
    .catch((err) => {
      failures += 1;
      console.error(`  FAIL  ${name}: ${err.message}`);
    });
}

/** Starts a fake PEDP API that serves the given runs by id. */
function startFakeApi(runs) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const match = req.url.match(/^\/api\/tests\/runs\/([^/?]+)$/);
      const run = match && runs[decodeURIComponent(match[1])];
      if (!run) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'NotFound' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: run }));
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pedp-gate-test-'));
}

async function main() {
  console.log('Running PEDP CI Performance Gate tests...');

  await check('parseArgs handles flags and values; rejects dangling values', () => {
    const args = parseArgs(['--run-id', 'load-1', '--write-baseline', '--fail-on', 'warn']);
    assert.strictEqual(args['run-id'], 'load-1');
    assert.strictEqual(args['write-baseline'], true);
    assert.throws(() => parseArgs(['--run-id']), /Missing value/);
    assert.throws(() => parseArgs(['stray']), /Unexpected argument/);
  });

  await check('resolveConfig validates run id, fail-on and tolerance', () => {
    assert.throws(() => resolveConfig({}), /--run-id is required/);
    assert.throws(() => resolveConfig({ 'run-id': 'bad id!' }), /--run-id is required/);
    assert.throws(() => resolveConfig({ 'run-id': 'load-1', 'fail-on': 'INFO' }), /fail-on/);
    assert.throws(() => resolveConfig({ 'run-id': 'load-1', tolerance: '500' }), /tolerance/);
    const cfg = resolveConfig({ 'run-id': 'load-1' }, {});
    assert.strictEqual(cfg.failOn, 'FAIL');
    assert.strictEqual(cfg.apiBase, 'http://localhost:3001');
  });

  await check('healthy run with passing requirement -> gate passes (exit 0)', () => {
    const summary = buildGateSummary({
      run: healthyRun,
      analysis: require('./analyzer').analyzePerformance({ run: healthyRun, requirements: [{ ...requirements[0], target: 1000 }] }),
      config: { failOn: 'FAIL' },
      requirementsSource: 'x.json',
      baselineSource: null,
    });
    assert.strictEqual(summary.passed, true);
    assert.strictEqual(summary.exitCode, EXIT.PASS);
  });

  await check('failing run -> gate fails, reasons and markdown table are produced', () => {
    const analysis = require('./analyzer').analyzePerformance({ run: failingRun, requirements });
    const summary = buildGateSummary({ run: failingRun, analysis, config: { failOn: 'FAIL' }, requirementsSource: 'r.json', baselineSource: null });
    assert.strictEqual(summary.passed, false);
    assert.strictEqual(summary.exitCode, EXIT.GATE_FAILED);
    assert.ok(summary.failingReasons.some((r) => r.id === 'requirement-req-01'));
    const md = renderGateMarkdown(summary);
    assert.ok(md.includes('## Performance Gate: FAIL'));
    assert.ok(md.includes('| REQ-01 |'));
  });

  await check('WARN verdict passes by default but fails when --fail-on WARN', () => {
    const warnRun = {
      ...healthyRun,
      summary: { ...healthyRun.summary },
      timeSeries: [
        { bucket: 'a', activeThreads: 10, throughputRps: 50, p95ResponseTimeMs: 30, errorRatePct: 0 },
        { bucket: 'b', activeThreads: 20, throughputRps: 50, p95ResponseTimeMs: 31, errorRatePct: 0 },
        { bucket: 'c', activeThreads: 30, throughputRps: 50, p95ResponseTimeMs: 500, errorRatePct: 0 },
        { bucket: 'd', activeThreads: 40, throughputRps: 50, p95ResponseTimeMs: 32, errorRatePct: 0 },
      ],
    };
    const analysis = require('./analyzer').analyzePerformance({ run: warnRun });
    assert.strictEqual(analysis.verdict, 'WARN');
    const lenient = buildGateSummary({ run: warnRun, analysis, config: { failOn: 'FAIL' }, requirementsSource: null, baselineSource: null });
    const strict = buildGateSummary({ run: warnRun, analysis, config: { failOn: 'WARN' }, requirementsSource: null, baselineSource: null });
    assert.strictEqual(lenient.passed, true);
    assert.strictEqual(strict.passed, false);
  });

  await check('gate summary includes the executive narrative in JSON and Markdown', () => {
    const { buildRuleOnlyNarrative } = require('./narrative');
    const analysis = require('./analyzer').analyzePerformance({ run: failingRun, requirements });
    const narrative = buildRuleOnlyNarrative(analysis, failingRun);
    const summary = buildGateSummary({ run: failingRun, analysis, config: { failOn: 'FAIL' }, requirementsSource: null, baselineSource: null, narrative });
    assert.strictEqual(summary.executiveSummary.mode, 'rule-based');
    const md = renderGateMarkdown(summary);
    assert.ok(md.includes('### Summary'));
    assert.ok(md.includes('Overall verdict: FAIL.'));
  });

  await check('JMeter non-completed run is a gate failure even if metrics look fine', () => {
    const failedRun = { ...healthyRun, status: 'failed' };
    const analysis = require('./analyzer').analyzePerformance({ run: failedRun });
    const summary = buildGateSummary({ run: failedRun, analysis, config: { failOn: 'FAIL' }, requirementsSource: null, baselineSource: null });
    assert.strictEqual(summary.passed, false);
    assert.ok(summary.failingReasons.some((r) => r.id === 'run-not-completed'));
  });

  await check('runGate end-to-end: fetches run, writes artifacts, exit 1 on FAIL, exit 0 on PASS', async () => {
    const server = await startFakeApi({ [failingRun.runId]: failingRun, [healthyRun.runId]: healthyRun });
    const port = server.address().port;
    const dir = tmpDir();
    const reqFile = path.join(dir, 'requirements.json');
    fs.writeFileSync(reqFile, JSON.stringify(requirements));
    const logs = [];
    const log = (m) => logs.push(m);
    try {
      const failCode = await runGate(
        ['--run-id', failingRun.runId, '--api', `http://127.0.0.1:${port}`, '--requirements', reqFile, '--out', path.join(dir, 'fail')],
        { env: {}, log }
      );
      assert.strictEqual(failCode, EXIT.GATE_FAILED);
      const json = JSON.parse(fs.readFileSync(path.join(dir, 'fail', 'gate-summary.json'), 'utf8'));
      assert.strictEqual(json.passed, false);
      assert.ok(fs.existsSync(path.join(dir, 'fail', 'gate-summary.md')));

      const passCode = await runGate(
        ['--run-id', healthyRun.runId, '--api', `http://127.0.0.1:${port}`, '--out', path.join(dir, 'pass')],
        { env: {}, log }
      );
      assert.strictEqual(passCode, EXIT.PASS);
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('runGate returns exit 2 for unknown run, unreachable API, or bad requirements file', async () => {
    const server = await startFakeApi({});
    const port = server.address().port;
    const dir = tmpDir();
    const badReq = path.join(dir, 'bad.json');
    fs.writeFileSync(badReq, '{"not":"a list"}');
    const log = () => {};
    try {
      assert.strictEqual(await runGate(['--run-id', 'missing-run-1', '--api', `http://127.0.0.1:${port}`], { env: {}, log }), EXIT.ERROR);
      assert.strictEqual(await runGate(['--run-id', 'load-1', '--api', 'http://127.0.0.1:1'], { env: {}, log }), EXIT.ERROR);
      assert.strictEqual(
        await runGate(['--run-id', 'missing-run-1', '--api', `http://127.0.0.1:${port}`, '--requirements', badReq], { env: {}, log }),
        EXIT.ERROR
      );
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('--write-baseline promotes only PASS runs', async () => {
    const server = await startFakeApi({ [healthyRun.runId]: healthyRun, [failingRun.runId]: failingRun });
    const port = server.address().port;
    const dir = tmpDir();
    const target = path.join(dir, 'baselines', 'load.json');
    const log = () => {};
    try {
      await runGate(['--run-id', failingRun.runId, '--api', `http://127.0.0.1:${port}`, '--baseline', target, '--write-baseline', '--out', dir], { env: {}, log });
      assert.strictEqual(fs.existsSync(target), false, 'failing run must not become baseline');

      await runGate(['--run-id', healthyRun.runId, '--api', `http://127.0.0.1:${port}`, '--baseline', target, '--write-baseline', '--out', dir], { env: {}, log });
      const baseline = JSON.parse(fs.readFileSync(target, 'utf8'));
      assert.strictEqual(baseline.runId, healthyRun.runId);
      assert.ok(baseline.summary.p95ResponseTimeMs);
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  if (failures > 0) {
    console.error(`${failures} CI gate test(s) failed`);
    process.exit(1);
  }
  console.log('All CI performance gate tests passed!');
}

main();
