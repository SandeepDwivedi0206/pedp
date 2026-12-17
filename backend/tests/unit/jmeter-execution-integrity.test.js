const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const app = require('../../src/app');
const config = require('../../src/config/env');
const testService = require('../../src/services/testExecutionService');
const appConfigService = require('../../src/services/appConfigService');
const {
  RUN_STATES,
  assertValidTransition,
  transitionRunState,
} = require('../../src/execution/runStateMachine');

const ADMIN_TOKEN = config.security.adminApiToken;

const VALID_JTL = [
  'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect',
  '1767261600000,24,"GET /api/claims, page=1",200,OK,vu-1,text,true,,512,64,2,2,http://127.0.0.1:3001/api/claims,20,0,2',
  '1767261602000,48,"GET /api/claims, page=1",200,OK,vu-2,text,true,,512,64,4,4,http://127.0.0.1:3001/api/claims,44,0,3',
  '1767261604000,120,POST /api/claims,201,Created,vu-2,text,true,,256,128,4,4,http://127.0.0.1:3001/api/claims,115,0,2',
  '1767261606000,350,GET /api/reports/financial,500,Error,vu-3,text,false,HTTP 500,128,64,4,4,http://127.0.0.1:3001/api/reports/financial,340,0,2',
].join('\n');

function createMockChildProcess(pid = 42424) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.signalsReceived = [];
  child.kill = (sig) => {
    child.signalsReceived.push(sig);
    return true;
  };
  return child;
}

function readPropsFromArgs(args) {
  const props = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '-q' && args[i + 1] && fs.existsSync(args[i + 1])) {
      const content = fs.readFileSync(args[i + 1], 'utf8');
      for (const line of content.split(/\r?\n/)) {
        const idx = line.indexOf('=');
        if (idx > 0) {
          props[line.slice(0, idx)] = line.slice(idx + 1);
        }
      }
    }
  }
  return props;
}

describe('P2 Execution Integrity — Authoritative JMeter Execution Manager', () => {
  let tempRoot;
  let tempResultsDir;
  let tempTargetsPath;
  let savedEnv = {};

  const ENV_KEYS = [
    'JMETER_RESULTS_DIR',
    'PEDP_APP_TARGETS_PATH',
    'PEDP_ALLOWED_PRIVATE_CIDRS',
    'PEDP_ALLOWED_TARGET_HOSTS',
    'PEDP_ALLOW_PRIVATE_TARGETS',
    'DD_API_KEY',
  ];

  beforeEach(() => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pedp-p2-exec-'));
    tempResultsDir = path.join(tempRoot, 'results');
    tempTargetsPath = path.join(tempRoot, 'app-targets.json');
    fs.mkdirSync(tempResultsDir, { recursive: true });
    process.env.JMETER_RESULTS_DIR = tempResultsDir;
    process.env.PEDP_APP_TARGETS_PATH = tempTargetsPath;
    delete process.env.PEDP_ALLOWED_PRIVATE_CIDRS;
    delete process.env.PEDP_ALLOWED_TARGET_HOSTS;
    delete process.env.PEDP_ALLOW_PRIVATE_TARGETS;
    delete process.env.DD_API_KEY;
    testService.resetStateForTesting();
    appConfigService.resetCacheForTesting();
  });

  afterEach(() => {
    testService.resetStateForTesting();
    appConfigService.resetCacheForTesting();
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('rejects invalid state transitions and enforces canonical lifecycle states', () => {
    assert.throws(
      () => assertValidTransition(RUN_STATES.QUEUED, RUN_STATES.COMPLETED),
      (err) => err.statusCode === 409 && err.code === 'InvalidRunStateTransition'
    );
    assert.throws(
      () => assertValidTransition(RUN_STATES.COMPLETED, RUN_STATES.RUNNING),
      (err) => err.statusCode === 409 && err.code === 'InvalidRunStateTransition'
    );
    assert.throws(
      () => assertValidTransition(RUN_STATES.FAILED, RUN_STATES.COMPLETED),
      (err) => err.statusCode === 409 && err.code === 'InvalidRunStateTransition'
    );
    assert.throws(
      () => assertValidTransition(RUN_STATES.CANCELLED, RUN_STATES.RUNNING),
      (err) => err.statusCode === 409 && err.code === 'InvalidRunStateTransition'
    );

    const rec = { status: RUN_STATES.QUEUED, stateHistory: [] };
    transitionRunState(rec, RUN_STATES.STARTING);
    transitionRunState(rec, RUN_STATES.RUNNING);
    transitionRunState(rec, RUN_STATES.COMPLETED);
    assert.equal(rec.status, RUN_STATES.COMPLETED);
    assert.equal(rec.stateHistory.length, 3);
  });

  it('invokes JMeter with shell:false, correct scenario/parameters, unique run dirs, and completes on valid JTL', async () => {
    const invocations = [];
    testService.configureExecutorForTesting({
      progressPollMs: 0,
      spawnImpl: (command, args, opts) => {
        const child = createMockChildProcess(50001 + invocations.length);
        const props = readPropsFromArgs(args);
        const lIdx = args.indexOf('-l');
        const oIdx = args.indexOf('-o');
        const jtlPath = args[lIdx + 1];
        const htmlDir = args[oIdx + 1];
        const jmxPath = args[args.indexOf('-t') + 1];
        const propFiles = args.filter((_, i) => args[i - 1] === '-q');
        invocations.push({ command, args, opts, props, jtlPath, htmlDir, jmxPath, propFiles });

        setImmediate(() => {
          fs.writeFileSync(jtlPath, `${VALID_JTL}\n`, 'utf8');
          fs.mkdirSync(htmlDir, { recursive: true });
          fs.writeFileSync(path.join(htmlDir, 'index.html'), '<html>JMeter Dashboard</html>', 'utf8');
          fs.writeFileSync(
            path.join(htmlDir, 'statistics.json'),
            JSON.stringify({ Total: { sampleCount: 4, errorCount: 1 } }),
            'utf8'
          );
          fs.writeFileSync(path.join(path.dirname(jtlPath), 'jmeter.log'), 'JMeter completed', 'utf8');
          child.emit('close', 0, null);
        });
        return child;
      },
    });

    const res1 = await request(app)
      .post('/api/tests/runs')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        scenario: 'stress',
        users: 40,
        rampUp: 10,
        duration: 40,
        thinkTimeMs: 150,
        safetyGuard: { maxErrorRatePct: 5, maxAvgLatencyMs: 2500, minSamples: 50 },
      });

    assert.equal(res1.status, 202);
    const runId1 = res1.body.data.runId;
    assert.equal(res1.body.data.executor, 'apache-jmeter-5.6.3');
    await testService.waitForRunCompletion(runId1);

    assert.equal(invocations.length, 1);
    const inv = invocations[0];
    assert.equal(inv.opts.shell, false, 'JMeter must NEVER be spawned via shell');
    assert.ok(inv.jmxPath.endsWith('stress-test.jmx'));
    assert.equal(inv.props.SCENARIO_NAME, 'stress');
    assert.equal(inv.props.TEST_RUN_ID, runId1);
    assert.equal(inv.props.STAGE1_USERS, '10');
    assert.equal(inv.props.STAGE4_USERS, '10');
    assert.equal(inv.props.MAX_ERROR_RATE_PCT, '5');
    assert.equal(inv.props.MAX_AVG_LATENCY_MS, '2500');
    assert.equal(inv.props.SAFETY_MIN_SAMPLES, '50');

    // Temporary property files must be cleaned up after completion
    for (const pf of inv.propFiles) {
      assert.equal(fs.existsSync(pf), false, `Temp prop file ${pf} should be cleaned up`);
    }

    const detailRes = await request(app).get(`/api/tests/runs/${runId1}`);
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.body.data.status, RUN_STATES.COMPLETED);
    assert.equal(detailRes.body.data.hasHtmlReport, true);
    assert.equal(detailRes.body.data.summary.totalRequests, 4);
    assert.equal(detailRes.body.data.summary.errorCount, 1);
    assert.equal(detailRes.body.data.summary.errorRatePct, 25);
    assert.ok(detailRes.body.data.summary.endpoints['GET /api/claims, page=1']);
    assert.equal(detailRes.body.data.infraSnapshot.telemetryScope, 'run-scoped');

    // Second run produces a distinct runId and isolated directory
    const res2 = await request(app)
      .post('/api/tests/runs')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({ scenario: 'spike', users: 30, rampUp: 5, duration: 20 });
    assert.equal(res2.status, 202);
    const runId2 = res2.body.data.runId;
    await testService.waitForRunCompletion(runId2);

    assert.notEqual(runId1, runId2);
    assert.notEqual(path.dirname(invocations[0].jtlPath), path.dirname(invocations[1].jtlPath));
    assert.ok(invocations[1].jmxPath.endsWith('spike-test.jmx'));
    assert.equal(invocations[1].props.SPIKE_USERS, '24');
  });

  it('prevents concurrent overlapping execution (409) and allows subsequent run after cancellation + cleanup', async () => {
    let activeChild = null;
    const killedTargets = [];

    testService.configureExecutorForTesting({
      progressPollMs: 0,
      forceKillAfterMs: 30,
      killImpl: (pid, sig) => {
        killedTargets.push({ pid, sig });
        if (sig === 'SIGKILL' && activeChild) {
          setImmediate(() => activeChild.emit('close', null, 'SIGKILL'));
        }
      },
      spawnImpl: (_cmd, args) => {
        activeChild = createMockChildProcess(60001);
        const jtlPath = args[args.indexOf('-l') + 1];
        // Write partial JTL with a truncated tail line as if killed mid-write
        fs.writeFileSync(
          jtlPath,
          `${VALID_JTL}\n1767261608000,99,"GET /api/trunc`,
          'utf8'
        );
        // Simulate a stubborn JVM that ignores SIGTERM and exits only on SIGKILL
        activeChild.kill = (sig) => {
          killedTargets.push({ pid: activeChild.pid, sig });
          if (sig === 'SIGKILL') {
            setImmediate(() => activeChild.emit('close', null, 'SIGKILL'));
          }
          return true;
        };
        return activeChild;
      },
    });

    const first = await request(app)
      .post('/api/tests/runs')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({ scenario: 'load', users: 10, rampUp: 2, duration: 30 });
    assert.equal(first.status, 202);
    const runId = first.body.data.runId;

    // Wait a tick for async launch to transition into RUNNING
    await new Promise((r) => setTimeout(r, 25));

    // Concurrent second run must be rejected with 409 RunAlreadyActive
    const overlap = await request(app)
      .post('/api/tests/runs')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({ scenario: 'smoke', users: 2, rampUp: 1, duration: 10 });
    assert.equal(overlap.status, 409);
    assert.equal(overlap.body.error.code, 'RunAlreadyActive');

    // Cancel active run -> transitions to STOPPING -> escalates SIGTERM -> SIGKILL -> CANCELLED
    const stopRes = await request(app)
      .post(`/api/tests/runs/${runId}/stop`)
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN);
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.body.data.status, RUN_STATES.STOPPING);

    await testService.waitForRunCompletion(runId);

    const signals = killedTargets.map((k) => k.sig);
    assert.ok(signals.includes('SIGTERM'), 'Cancellation must send SIGTERM first');
    assert.ok(signals.includes('SIGKILL'), 'Stubborn process must be escalated to SIGKILL');

    const finalRes = await request(app).get(`/api/tests/runs/${runId}`);
    assert.equal(finalRes.body.data.status, RUN_STATES.CANCELLED);
    assert.equal(finalRes.body.data.dataQuality.partial, true);
    assert.equal(finalRes.body.data.dataQuality.malformedRows, 1);

    // Active lock must be cleared so subsequent runs are never blocked
    assert.equal(testService.getActiveStatus().active, false);
  });

  it('marks run FAILED on non-zero exit code, missing JTL, or malformed JTL (never falsely COMPLETED)', async () => {
    // 1. Non-zero exit code
    testService.configureExecutorForTesting({
      progressPollMs: 0,
      spawnImpl: () => {
        const child = createMockChildProcess(70001);
        setImmediate(() => {
          child.stderr.emit('data', 'Fatal JVM error: OutOfMemoryError');
          child.emit('close', 1, null);
        });
        return child;
      },
    });
    const nonZero = await request(app)
      .post('/api/tests/runs')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({ scenario: 'smoke', users: 2, rampUp: 1, duration: 10 });
    await testService.waitForRunCompletion(nonZero.body.data.runId);
    const nonZeroDetail = testService.getRunById(nonZero.body.data.runId);
    assert.equal(nonZeroDetail.status, RUN_STATES.FAILED);
    assert.equal(nonZeroDetail.exitCode, 1);
    assert.match(nonZeroDetail.error, /non-zero code 1/i);

    // 2. Exit 0 but missing JTL
    testService.configureExecutorForTesting({
      progressPollMs: 0,
      spawnImpl: () => {
        const child = createMockChildProcess(70002);
        setImmediate(() => child.emit('close', 0, null));
        return child;
      },
    });
    const missingJtl = await request(app)
      .post('/api/tests/runs')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({ scenario: 'smoke', users: 2, rampUp: 1, duration: 10 });
    await testService.waitForRunCompletion(missingJtl.body.data.runId);
    const missingDetail = testService.getRunById(missingJtl.body.data.runId);
    assert.equal(missingDetail.status, RUN_STATES.FAILED);
    assert.match(missingDetail.error, /artifact validation failed/i);

    // 3. Exit 0 with malformed JTL (missing required columns)
    testService.configureExecutorForTesting({
      progressPollMs: 0,
      spawnImpl: (_cmd, args) => {
        const child = createMockChildProcess(70003);
        const jtlPath = args[args.indexOf('-l') + 1];
        setImmediate(() => {
          fs.writeFileSync(jtlPath, 'foo,bar\n1,2\n', 'utf8');
          child.emit('close', 0, null);
        });
        return child;
      },
    });
    const badJtl = await request(app)
      .post('/api/tests/runs')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({ scenario: 'smoke', users: 2, rampUp: 1, duration: 10 });
    await testService.waitForRunCompletion(badJtl.body.data.runId);
    const badDetail = testService.getRunById(badJtl.body.data.runId);
    assert.equal(badDetail.status, RUN_STATES.FAILED);
    assert.match(badDetail.error, /missing required column/i);
  });

  it('enforces P1 target authorization and keeps custom app credentials out of CLI argv and JMX XML', async () => {
    process.env.PEDP_ALLOWED_PRIVATE_CIDRS = '10.42.0.0/16';
    process.env.PEDP_ALLOWED_TARGET_HOSTS = 'qa-api.corp.internal';
    const secretVal = 'Bearer ultra_secret_p2_token_xyz';

    const createAppRes = await request(app)
      .post('/api/apps')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        name: 'QA Staging API',
        baseUrl: 'http://qa-api.corp.internal:8080',
        headers: { Authorization: secretVal },
        endpoints: [{ label: 'GET /orders', method: 'GET', path: '/orders', weight: 100 }],
      });
    assert.equal(createAppRes.status, 201);
    const customAppId = createAppRes.body.data.id;

    let capturedArgs = null;
    let capturedJmxXml = '';
    let capturedTempFiles = [];

    testService.configureExecutorForTesting({
      progressPollMs: 0,
      dnsLookup: async () => [{ address: '10.42.8.15', family: 4 }],
      spawnImpl: (_cmd, args) => {
        const child = createMockChildProcess(80001);
        capturedArgs = [...args];
        const jmxPath = args[args.indexOf('-t') + 1];
        capturedJmxXml = fs.readFileSync(jmxPath, 'utf8');
        capturedTempFiles = [jmxPath, ...args.filter((_, i) => args[i - 1] === '-q')];
        const jtlPath = args[args.indexOf('-l') + 1];
        const htmlDir = args[args.indexOf('-o') + 1];
        setImmediate(() => {
          fs.writeFileSync(jtlPath, `${VALID_JTL}\n`, 'utf8');
          fs.mkdirSync(htmlDir, { recursive: true });
          fs.writeFileSync(path.join(htmlDir, 'index.html'), '<html>JMeter Dashboard</html>', 'utf8');
          fs.writeFileSync(
            path.join(htmlDir, 'statistics.json'),
            JSON.stringify({ Total: { sampleCount: 4, errorCount: 1 } }),
            'utf8'
          );
          child.emit('close', 0, null);
        });
        return child;
      },
    });

    const runRes = await request(app)
      .post('/api/tests/runs')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({ appId: customAppId, scenario: 'smoke', users: 3, rampUp: 1, duration: 10 });
    assert.equal(runRes.status, 202);
    await testService.waitForRunCompletion(runRes.body.data.runId);

    // Zero secret leakage in argv or JMX XML, and redirects disabled in JMeter samplers
    assert.ok(!capturedArgs.join(' ').includes('ultra_secret_p2_token_xyz'));
    assert.ok(!capturedJmxXml.includes('ultra_secret_p2_token_xyz'));
    assert.ok(capturedJmxXml.includes('<boolProp name="HTTPSampler.follow_redirects">false</boolProp>'));
    assert.ok(capturedJmxXml.includes('${__P(PEDP_CUSTOM_HEADER_0,)}'));

    // Every ephemeral JMX and secrets property file must be removed on completion
    for (const f of capturedTempFiles) {
      assert.equal(fs.existsSync(f), false, `Ephemeral file ${f} must be deleted after exit`);
    }

    // Revoking allowlist blocks execution immediately with 403
    delete process.env.PEDP_ALLOWED_TARGET_HOSTS;
    delete process.env.PEDP_ALLOWED_PRIVATE_CIDRS;
    const blockedRes = await request(app)
      .post('/api/tests/runs')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({ appId: customAppId, scenario: 'smoke', users: 3, rampUp: 1, duration: 10 });
    assert.equal(blockedRes.status, 403);
  });
});
