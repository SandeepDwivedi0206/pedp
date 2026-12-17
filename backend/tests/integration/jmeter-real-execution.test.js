const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const app = require('../../src/app');
const config = require('../../src/config/env');
const testService = require('../../src/services/testExecutionService');
const appConfigService = require('../../src/services/appConfigService');
const { RUN_STATES } = require('../../src/execution/runStateMachine');
const { detectOrphanedProcesses } = require('../../src/execution/jmeterAdapter');

const ADMIN_TOKEN = config.security.adminApiToken;

function hasLocalJMeter() {
  const pathDirs = String(process.env.PATH || '').split(path.delimiter);
  for (const dir of pathDirs) {
    if (!dir) continue;
    if (
      fs.existsSync(path.join(dir, 'ApacheJMeter.jar')) ||
      fs.existsSync(path.join(dir, 'jmeter')) ||
      fs.existsSync(path.join(dir, 'jmeter.bat'))
    ) {
      return true;
    }
  }
  return Boolean(process.env.JMETER_HOME && fs.existsSync(path.join(process.env.JMETER_HOME, 'bin', 'ApacheJMeter.jar')));
}

describe('P2 Real Apache JMeter Integration Test', { skip: !hasLocalJMeter() }, () => {
  let server;
  let port;
  let tempRoot;
  let tempResultsDir;
  let tempTargetsPath;
  let receivedAuthHeaders = [];
  let receivedRunIds = [];
  let savedEnv = {};

  const ENV_KEYS = [
    'JMETER_RESULTS_DIR',
    'PEDP_APP_TARGETS_PATH',
    'PEDP_ALLOWED_PRIVATE_CIDRS',
    'PEDP_ALLOWED_TARGET_HOSTS',
    'PEDP_ALLOW_PRIVATE_TARGETS',
  ];

  before(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pedp-p2-real-jmeter-'));
    tempResultsDir = path.join(tempRoot, 'results');
    tempTargetsPath = path.join(tempRoot, 'app-targets.json');
    fs.mkdirSync(tempResultsDir, { recursive: true });

    process.env.JMETER_RESULTS_DIR = tempResultsDir;
    process.env.PEDP_APP_TARGETS_PATH = tempTargetsPath;
    process.env.PEDP_ALLOWED_PRIVATE_CIDRS = '127.0.0.1/32';
    delete process.env.PEDP_ALLOWED_TARGET_HOSTS;
    delete process.env.PEDP_ALLOW_PRIVATE_TARGETS;

    testService.resetStateForTesting();
    appConfigService.resetCacheForTesting();

    server = http.createServer((req, res) => {
      if (req.headers.authorization) {
        receivedAuthHeaders.push(req.headers.authorization);
      }
      if (req.headers['x-pedp-run-id']) {
        receivedRunIds.push(req.headers['x-pedp-run-id']);
      }
      if (req.url === '/redirect-meta') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, url: req.url }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });

  after(async () => {
    testService.resetStateForTesting();
    appConfigService.resetCacheForTesting();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('executes a real Apache JMeter run end-to-end, generates JTL + HTML Dashboard, and cleans up temp secrets', async () => {
    const secretToken = 'Bearer real_jmeter_integration_secret_007';
    const createRes = await request(app)
      .post('/api/apps')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        name: 'Local Integration Target',
        baseUrl: `http://127.0.0.1:${port}`,
        healthPath: '/health',
        headers: { Authorization: secretToken },
        endpoints: [
          { label: 'GET /health', method: 'GET', path: '/health', weight: 50 },
          { label: 'GET /orders', method: 'GET', path: '/orders', weight: 50 },
        ],
      });
    assert.equal(createRes.status, 201);
    const appId = createRes.body.data.id;

    const startRes = await request(app)
      .post('/api/tests/runs')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        appId,
        scenario: 'smoke',
        users: 2,
        rampUp: 1,
        duration: 5,
        thinkTimeMs: 200,
      });

    assert.equal(startRes.status, 202);
    const runId = startRes.body.data.runId;
    await testService.waitForRunCompletion(runId);

    const detailRes = await request(app).get(`/api/tests/runs/${runId}`);
    assert.equal(detailRes.status, 200);
    const run = detailRes.body.data;

    assert.equal(run.status, RUN_STATES.COMPLETED, `Expected COMPLETED, got ${run.status}: ${run.error}`);
    assert.equal(run.exitCode, 0);
    assert.ok(run.summary.totalRequests >= 1, `Expected >=1 real JMeter samples, got ${run.summary.totalRequests}`);
    assert.equal(run.summary.errorCount, 0);
    assert.equal(run.hasHtmlReport, true, 'Real JMeter must generate HTML Dashboard');
    assert.ok(run.timeSeries.length >= 1, 'Canonical JTL timeSeries should be populated');
    assert.ok(run.timeSeries[0].bucket, 'TimeSeries must carry canonical bucket field');
    assert.equal(run.egressSecurity?.enforced, true, 'Egress proxy must be enforced on real JMeter runs');
    assert.ok(
      run.egressSecurity?.totalForwarded >= 1,
      `Real JMeter traffic must traverse the authorizing egress proxy, got totalForwarded=${run.egressSecurity?.totalForwarded}`
    );

    // Verify JMeter transmitted the decrypted secret & run ID header, and cleaned up all dotfiles
    assert.ok(receivedAuthHeaders.includes(secretToken), 'JMeter must forward Authorization from ephemeral secrets file');
    assert.ok(receivedRunIds.includes(runId), 'JMeter must forward X-PEDP-Run-Id');

    const runDir = path.join(tempResultsDir, runId);
    const leftoverTemp = fs.readdirSync(runDir).filter((f) => f.startsWith('.pedp-'));
    assert.deepEqual(leftoverTemp, [], 'All ephemeral JMX and secret property files must be deleted');

    const metaRaw = fs.readFileSync(path.join(runDir, 'run-metadata.json'), 'utf8');
    assert.ok(!metaRaw.includes('real_jmeter_integration_secret_007'), 'run-metadata.json must never contain secrets');

    // Analysis endpoint uses run-scoped telemetry recorded during this run
    const analysisRes = await request(app).get(`/api/tests/runs/${runId}/analysis`);
    assert.equal(analysisRes.status, 200);
    assert.equal(analysisRes.body.data.telemetryScope, 'run-scoped');
    assert.ok(['PASS', 'WARN'].includes(analysisRes.body.data.verdict));
  });

  it('blocks real Apache JMeter redirect-to-cloud-metadata attempts at the egress proxy layer', async () => {
    const createRes = await request(app)
      .post('/api/apps')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        name: 'Redirect SSRF Integration Target',
        baseUrl: `http://127.0.0.1:${port}`,
        healthPath: '/health',
        endpoints: [
          { label: 'GET /redirect-meta', method: 'GET', path: '/redirect-meta', weight: 100 },
        ],
      });
    assert.equal(createRes.status, 201);

    const startRes = await request(app)
      .post('/api/tests/runs')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        appId: createRes.body.data.id,
        scenario: 'smoke',
        users: 1,
        rampUp: 1,
        duration: 5,
        thinkTimeMs: 250,
      });
    assert.equal(startRes.status, 202);
    const runId = startRes.body.data.runId;
    await testService.waitForRunCompletion(runId);

    const detail = testService.getRunById(runId);
    assert.equal(detail.egressSecurity?.enforced, true);
    assert.ok(
      detail.egressSecurity?.totalBlocked >= 1,
      `Egress proxy must block 302 redirect to metadata, got totalBlocked=${detail.egressSecurity?.totalBlocked}`
    );
    assert.ok(
      detail.egressSecurity.blockedAttempts.some((b) => b.code === 'RedirectBlockedByPolicy'),
      'Blocked attempt log must record RedirectBlockedByPolicy'
    );
    assert.ok(detail.summary.errorCount >= 1, 'Blocked 403 responses should register as errors in JTL');
  });

  it('terminates a live real Apache JMeter JVM cleanly on cancellation with zero orphaned processes or leftover secrets', async () => {
    const createRes = await request(app)
      .post('/api/apps')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        name: 'Cancel Real JMeter Target',
        baseUrl: `http://127.0.0.1:${port}`,
        healthPath: '/health',
        headers: { Authorization: 'Bearer cancel_real_jvm_secret_999' },
        endpoints: [{ label: 'GET /health', method: 'GET', path: '/health', weight: 100 }],
      });
    assert.equal(createRes.status, 201);

    const startRes = await request(app)
      .post('/api/tests/runs')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        appId: createRes.body.data.id,
        scenario: 'smoke',
        users: 2,
        rampUp: 1,
        duration: 25,
        thinkTimeMs: 500,
      });
    assert.equal(startRes.status, 202);
    const runId = startRes.body.data.runId;

    // Wait briefly so the real JVM has started and created its PID marker + secret file
    await new Promise((r) => setTimeout(r, 1500));

    const stopRes = await request(app)
      .post(`/api/tests/runs/${runId}/stop`)
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN);
    assert.equal(stopRes.status, 200);

    await testService.waitForRunCompletion(runId);

    const detail = testService.getRunById(runId);
    assert.equal(detail.status, RUN_STATES.CANCELLED);
    assert.equal(testService.getActiveStatus().active, false);

    const runDir = path.join(tempResultsDir, runId);
    const leftoverTemp = fs.readdirSync(runDir).filter((f) => f.startsWith('.pedp-'));
    assert.deepEqual(leftoverTemp, [], 'Temp secret, JMX, and PID marker files must be removed after cancel');

    const orphanScan = detectOrphanedProcesses(tempResultsDir);
    assert.equal(orphanScan.orphans.length, 0, 'Zero live orphaned JMeter JVMs may remain after cancellation');
  });
});
