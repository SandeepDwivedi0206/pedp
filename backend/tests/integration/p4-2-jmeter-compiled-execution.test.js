/**
 * PEDP P4.2 — Real Apache JMeter 5.6.3 Compiled Workload Execution Integration Tests
 *
 * Launches the REAL Apache JMeter 5.6.3 JVM via jmeterAdapter.js + P2.1 Authorizing Egress Proxy
 * against a local ephemeral HTTP target server to prove end-to-end:
 *   1. Multi-step VU sequential-stage journey with CSV parameterization, JSONPath + Header
 *      correlation, status/JSON assertions, encrypted credential injection (zero secrets in JMX),
 *      valid JTL, and valid HTML Dashboard report.
 *   2. RPS-driven compiled workload with ConstantThroughputTimer.
 *   3. Assertion failures & redirect-to-cloud-metadata blocking at the P2.1 Egress Proxy.
 *   4. Clean live cancellation with zero leaked temp JMX / secret files.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { launchJMeterRun } = require('../../src/execution/jmeterAdapter');
const { createWorkloadDefinition } = require('../../src/workload/workloadDefinition');
const { validateAndNormalizeJourney } = require('../../src/workload/journeyDefinition');
const { buildExecutionContract } = require('../../src/workload/executionContract');
const { parseJtlFile } = require('../../../analysis/jtlNormalizer');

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

describe(
  'P4.2 Real Apache JMeter 5.6.3 Compiled Workload Execution Integration',
  { skip: !hasLocalJMeter() ? 'Apache JMeter not installed' : false },
  () => {
    let targetServer;
    let targetPort;
    let tempRoot;
    let receivedRequests = [];
    let savedEnv = {};

    const ENV_KEYS = [
      'PEDP_ALLOWED_PRIVATE_CIDRS',
      'PEDP_ALLOWED_TARGET_HOSTS',
      'JMETER_RESULTS_DIR',
    ];

    before(async () => {
      for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
      tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pedp-p42-jmeter-real-'));
      process.env.JMETER_RESULTS_DIR = path.join(tempRoot, 'results');
      process.env.PEDP_ALLOWED_PRIVATE_CIDRS = '127.0.0.1/32';
      process.env.PEDP_ALLOWED_TARGET_HOSTS = '127.0.0.1';

      targetServer = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          receivedRequests.push({
            method: req.method,
            url: req.url,
            headers: req.headers,
            body,
          });

          if (req.url === '/api/session' && req.method === 'POST') {
            res.writeHead(201, {
              'Content-Type': 'application/json',
              'X-Trace-Token': 'trace-hdr-7788',
            });
            res.end(JSON.stringify({ status: 'ok', token: 'sess-tok-9900' }));
            return;
          }

          if (req.url.startsWith('/api/claims/')) {
            const hasCorrelatedSession = req.headers['x-session-token'] === 'sess-tok-9900';
            const hasCorrelatedHeader = req.headers['x-trace-ref'] === 'trace-hdr-7788';
            const hasEnvSecret = req.headers.authorization === 'Bearer p42_real_jmeter_secret_42';
            if (hasCorrelatedSession && hasCorrelatedHeader && hasEnvSecret) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ status: 'verified', claimUrl: req.url }));
            } else {
              res.writeHead(401, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'Missing correlated headers or env auth' }));
            }
            return;
          }

          if (req.url === '/api/redirect-metadata') {
            res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
            res.end();
            return;
          }

          if (req.url === '/api/bad-json') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'unexpected_value' }));
            return;
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
      });

      await new Promise((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
      targetPort = targetServer.address().port;
    });

    after(async () => {
      if (targetServer) {
        await new Promise((resolve) => targetServer.close(resolve));
      }
      for (const k of ENV_KEYS) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
      if (tempRoot && fs.existsSync(tempRoot)) {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    });

    it('1. Executes compiled multi-stage VU journey with CSV parameterization, JSONPath & Header correlation, and encrypted auth through real JMeter 5.6.3 + P2.1 Egress Proxy', async () => {
      receivedRequests = [];
      const csvPath = path.join(tempRoot, 'claims-param.csv');
      fs.writeFileSync(csvPath, 'claimId,memberId\nCLM-501,MEM-1\nCLM-502,MEM-2\nCLM-503,MEM-3\n', 'utf8');

      const wl = createWorkloadDefinition({
        name: 'Real JMeter Staged VU',
        pattern: 'load',
        loadModel: 'vu',
        stages: [
          { stageId: 's1', name: 'Stage 1', durationSeconds: 2, rampUpSeconds: 1, targetVus: 1, executionOrder: 1 },
          { stageId: 's2', name: 'Stage 2', durationSeconds: 2, rampUpSeconds: 1, targetVus: 2, executionOrder: 2 },
        ],
      });
      const journey = validateAndNormalizeJourney({
        name: 'Correlated Claims Flow',
        steps: [
          {
            stepKey: 'session',
            name: 'POST /api/session',
            executionOrder: 1,
            stepType: 'http_request',
            httpMethod: 'POST',
            requestPath: '/api/session',
            payloadTemplate: { memberId: '{{memberId}}' },
            expectedStatusCodes: [201],
            extractors: [
              { source: 'json_path', expression: '$.token', variableName: 'sessToken', required: true },
              { source: 'header', expression: 'X-Trace-Token', variableName: 'traceRef', required: true },
            ],
            assertions: [{ type: 'json_path', path: '$.status', expectedValue: 'ok', existsOnly: false }],
          },
          { stepKey: 'pause', name: 'Short Pause', executionOrder: 2, stepType: 'think_time', thinkTimeMs: 50 },
          {
            stepKey: 'claim',
            name: 'GET /api/claims/{{claimId}}',
            executionOrder: 3,
            stepType: 'http_request',
            httpMethod: 'GET',
            requestPath: '/api/claims/{{claimId}}',
            headers: { 'X-Session-Token': '{{sessToken}}', 'X-Trace-Ref': '{{traceRef}}' },
            expectedStatusCodes: [200],
            assertions: [{ type: 'json_path', path: '$.status', expectedValue: 'verified', existsOnly: false }],
          },
        ],
      });

      const baseUrl = `http://127.0.0.1:${targetPort}`;
      const contract = buildExecutionContract({
        runId: 'p42-real-vu-01',
        application: { id: 'p42-mock-app', name: 'P4.2 Mock Target', builtIn: false },
        environment: { id: 'p42-mock-app-default', name: 'default', baseUrl },
        workloadDefinition: wl.definition,
        workloadVersion: 1,
        journeys: [journey],
        effectivePolicy: wl.effectivePolicy,
      });

      const runDir = path.join(tempRoot, 'results', 'p42-real-vu-01');
      const handle = await launchJMeterRun({
        runId: 'p42-real-vu-01',
        scenario: { id: 'load', testType: 'load', planFile: 'load-test.jmx', weights: {} },
        params: {
          users: 2,
          rampUp: 1,
          duration: 4,
          thinkTimeMs: 50,
          targetApp: {
            id: 'p42-mock-app',
            name: 'P4.2 Mock Target',
            builtIn: false,
            baseUrl,
            headers: { Authorization: 'Bearer p42_real_jmeter_secret_42' },
          },
          compiledPlan: {
            executionContract: contract,
            journeys: [journey],
            datasets: [
              {
                datasetKey: 'claims-param',
                name: 'Claims Param',
                versionNumber: 1,
                columns: ['claimId', 'memberId'],
                allocationMode: 'sequential',
                exhaustionPolicy: 'recycle',
                resolvedPath: csvPath,
              },
            ],
          },
        },
        runDir,
      });

      const exitRes = await handle.completionPromise;
      assert.equal(exitRes.exitCode, 0, `JMeter exited with ${exitRes.exitCode}: ${exitRes.stderrTail}`);

      // Verify JTL integrity & HTML Dashboard
      const jtlPath = path.join(runDir, 'results.jtl');
      const parsed = parseJtlFile(jtlPath, { expectedRunId: 'p42-real-vu-01' });
      assert.equal(parsed.valid, true);
      assert.ok(parsed.summary.totalRequests >= 4, `Expected >= 4 measured samples, got ${parsed.summary.totalRequests}`);
      assert.equal(parsed.summary.errorRatePct, 0, 'All correlated + authenticated requests must succeed with 0% error');
      assert.ok(fs.existsSync(path.join(runDir, 'html-report', 'index.html')), 'HTML Dashboard must be generated');

      // Verify target actually received parameterized claimId + correlated JSONPath/header tokens + env auth!
      const claimReqs = receivedRequests.filter((r) => r.url.startsWith('/api/claims/CLM-50'));
      assert.ok(claimReqs.length >= 1, 'Target must receive CSV-parameterized /api/claims/CLM-50x requests');
      assert.equal(claimReqs[0].headers['x-session-token'], 'sess-tok-9900');
      assert.equal(claimReqs[0].headers['x-trace-ref'], 'trace-hdr-7788');
      assert.equal(claimReqs[0].headers.authorization, 'Bearer p42_real_jmeter_secret_42');

      // Verify all temporary compiled JMX and secret property files were cleaned up!
      const leftover = fs.readdirSync(runDir).filter((f) => f.startsWith('.pedp-'));
      assert.deepEqual(leftover, [], `Expected zero leftover .pedp-* temp files, found: ${JSON.stringify(leftover)}`);
    });

    it('2. Executes compiled RPS-driven workload through real Apache JMeter 5.6.3 with ConstantThroughputTimer', async () => {
      const wl = createWorkloadDefinition({
        name: 'Real JMeter RPS',
        pattern: 'load',
        loadModel: 'rps',
        targetRps: 5,
        concurrencyLimit: 4,
        durationSeconds: 3,
        rampUpSeconds: 1,
      });
      const journey = validateAndNormalizeJourney({
        name: 'Health RPS Journey',
        steps: [{ stepKey: 'h', name: 'GET /health', stepType: 'http_request', httpMethod: 'GET', requestPath: '/health' }],
      });
      const baseUrl = `http://127.0.0.1:${targetPort}`;
      const contract = buildExecutionContract({
        runId: 'p42-real-rps-01',
        application: { id: 'p42-mock-app', name: 'P4.2 Mock Target', builtIn: false },
        environment: { id: 'p42-mock-app-default', name: 'default', baseUrl },
        workloadDefinition: wl.definition,
        workloadVersion: 1,
        journeys: [journey],
        effectivePolicy: wl.effectivePolicy,
      });

      const runDir = path.join(tempRoot, 'results', 'p42-real-rps-01');
      const handle = await launchJMeterRun({
        runId: 'p42-real-rps-01',
        scenario: { id: 'load', testType: 'load', planFile: 'load-test.jmx', weights: {} },
        params: {
          users: 4,
          rampUp: 1,
          duration: 3,
          thinkTimeMs: 0,
          targetApp: { id: 'p42-mock-app', name: 'P4.2 Mock Target', builtIn: false, baseUrl, headers: {} },
          compiledPlan: { executionContract: contract, journeys: [journey], datasets: [] },
        },
        runDir,
      });

      const exitRes = await handle.completionPromise;
      assert.equal(exitRes.exitCode, 0);
      const parsed = parseJtlFile(path.join(runDir, 'results.jtl'), { expectedRunId: 'p42-real-rps-01' });
      assert.equal(parsed.valid, true);
      assert.ok(parsed.summary.totalRequests >= 2);
      assert.equal(parsed.summary.errorRatePct, 0);
    });

    it('3. Blocks redirect-to-cloud-metadata via P2.1 Egress Proxy and flags assertion failures accurately in JTL', async () => {
      const wl = createWorkloadDefinition({
        name: 'Real JMeter Security & Assertion Check',
        pattern: 'smoke',
        loadModel: 'vu',
        virtualUsers: 1,
        durationSeconds: 2,
        rampUpSeconds: 0,
      });
      const journey = validateAndNormalizeJourney({
        name: 'Redirect & Bad Assertion Journey',
        steps: [
          {
            stepKey: 'redir',
            name: 'Redirect To Metadata',
            executionOrder: 1,
            stepType: 'http_request',
            httpMethod: 'GET',
            requestPath: '/api/redirect-metadata',
            expectedStatusCodes: [200],
          },
          {
            stepKey: 'bad',
            name: 'JSON Assertion Failure',
            executionOrder: 2,
            stepType: 'http_request',
            httpMethod: 'GET',
            requestPath: '/api/bad-json',
            expectedStatusCodes: [200],
            assertions: [{ type: 'json_path', path: '$.status', expectedValue: 'expected_ok', existsOnly: false }],
          },
        ],
      });
      const baseUrl = `http://127.0.0.1:${targetPort}`;
      const contract = buildExecutionContract({
        runId: 'p42-real-sec-01',
        application: { id: 'p42-mock-app', name: 'P4.2 Mock Target', builtIn: false },
        environment: { id: 'p42-mock-app-default', name: 'default', baseUrl },
        workloadDefinition: wl.definition,
        workloadVersion: 1,
        journeys: [journey],
        effectivePolicy: wl.effectivePolicy,
      });

      const runDir = path.join(tempRoot, 'results', 'p42-real-sec-01');
      const handle = await launchJMeterRun({
        runId: 'p42-real-sec-01',
        scenario: { id: 'smoke', testType: 'smoke', planFile: 'smoke-test.jmx', weights: {} },
        params: {
          users: 1,
          rampUp: 0,
          duration: 2,
          thinkTimeMs: 0,
          targetApp: { id: 'p42-mock-app', name: 'P4.2 Mock Target', builtIn: false, baseUrl, headers: {} },
          compiledPlan: { executionContract: contract, journeys: [journey], datasets: [] },
        },
        runDir,
      });

      const exitRes = await handle.completionPromise;
      assert.equal(exitRes.exitCode, 0);
      const parsed = parseJtlFile(path.join(runDir, 'results.jtl'), { expectedRunId: 'p42-real-sec-01' });
      assert.equal(parsed.valid, true);
      assert.ok(parsed.summary.errorRatePct > 0, 'Redirect block / assertion failures must be captured as errors in JTL');
    });

    it('4. Cancels a live compiled real Apache JMeter run cleanly with zero leftover temporary secrets or JMX files', async () => {
      const wl = createWorkloadDefinition({
        name: 'Real JMeter Cancel Test',
        pattern: 'load',
        loadModel: 'vu',
        virtualUsers: 1,
        durationSeconds: 30,
        rampUpSeconds: 1,
      });
      const journey = validateAndNormalizeJourney({
        name: 'Long Journey',
        steps: [
          { stepKey: 'h', name: 'GET /health', stepType: 'http_request', httpMethod: 'GET', requestPath: '/health' },
          { stepKey: 't', name: 'Pause', stepType: 'think_time', thinkTimeMs: 500 },
        ],
      });
      const baseUrl = `http://127.0.0.1:${targetPort}`;
      const contract = buildExecutionContract({
        runId: 'p42-real-cancel-01',
        application: { id: 'p42-mock-app', name: 'P4.2 Mock Target', builtIn: false },
        environment: { id: 'p42-mock-app-default', name: 'default', baseUrl },
        workloadDefinition: wl.definition,
        workloadVersion: 1,
        journeys: [journey],
        effectivePolicy: wl.effectivePolicy,
      });

      const runDir = path.join(tempRoot, 'results', 'p42-real-cancel-01');
      const handle = await launchJMeterRun({
        runId: 'p42-real-cancel-01',
        scenario: { id: 'load', testType: 'load', planFile: 'load-test.jmx', weights: {} },
        params: {
          users: 1,
          rampUp: 1,
          duration: 30,
          thinkTimeMs: 500,
          targetApp: {
            id: 'p42-mock-app',
            name: 'P4.2 Mock Target',
            builtIn: false,
            baseUrl,
            headers: { Authorization: 'Bearer cancel_secret_must_be_wiped' },
          },
          compiledPlan: { executionContract: contract, journeys: [journey], datasets: [] },
        },
        runDir,
      });

      setTimeout(() => handle.cancel(), 1200);
      await handle.completionPromise;

      const leftover = fs.readdirSync(runDir).filter((f) => f.startsWith('.pedp-'));
      assert.deepEqual(leftover, [], 'All temporary .pedp-* JMX and secret files must be deleted on cancellation');
    });

    it('5. Proves real multi-VU dataset exhaustion semantics: stop_test halts ALL VUs & ThreadGroups immediately without sending <EOF>, while stop_thread stops only exhausted threads', async () => {
      // --- Part A: stop_test across 4 active VUs + 2 sequential ThreadGroup stages (25s scheduled) ---
      const stopTestCsv = path.join(tempRoot, 'exhaust-stop-test.csv');
      fs.writeFileSync(stopTestCsv, 'rowId\nROW-1\nROW-2\nROW-3\nROW-4\nROW-5\nROW-6\n', 'utf8');

      const stopTestWl = createWorkloadDefinition({
        name: 'Multi-VU Stop-Test Exhaustion Proof',
        pattern: 'custom',
        loadModel: 'vu',
        thinkTimeMs: 100,
        stages: [
          { stageId: 'st1', name: 'Stage 1', durationSeconds: 15, rampUpSeconds: 0, targetVus: 4, executionOrder: 1 },
          { stageId: 'st2', name: 'Stage 2', durationSeconds: 10, rampUpSeconds: 0, targetVus: 4, executionOrder: 2 },
        ],
      });
      const stopTestJourney = validateAndNormalizeJourney({
        name: 'Dataset Row Probe',
        steps: [
          {
            stepKey: 'probe',
            name: 'GET /api/row',
            stepType: 'http_request',
            httpMethod: 'GET',
            requestPath: '/api/row/{{rowId}}',
            assertions: [{ type: 'status_code', expectedCodes: [200] }],
          },
        ],
      });
      const baseUrl = `http://127.0.0.1:${targetPort}`;
      const stopTestContract = buildExecutionContract({
        runId: 'p42-real-stop-test-01',
        application: { id: 'p42-mock-app', name: 'P4.2 Mock Target', builtIn: false },
        environment: { id: 'p42-mock-app-default', name: 'default', baseUrl },
        workloadDefinition: stopTestWl.definition,
        workloadVersion: 1,
        journeys: [stopTestJourney],
        datasets: [
          { datasetId: 201, datasetKey: 'ds-stop-test', name: 'StopTest CSV', versionNumber: 1, allocationMode: 'sequential', exhaustionPolicy: 'stop_test' },
        ],
        effectivePolicy: stopTestWl.effectivePolicy,
      });

      const reqStartIdx = receivedRequests.length;
      const t0 = Date.now();
      const stopTestRunDir = path.join(tempRoot, 'results', 'p42-real-stop-test-01');
      const stopTestHandle = await launchJMeterRun({
        runId: 'p42-real-stop-test-01',
        scenario: { id: 'load', testType: 'load', planFile: 'load-test.jmx', weights: {} },
        params: {
          users: 4,
          rampUp: 0,
          duration: 25,
          thinkTimeMs: 300,
          targetApp: { id: 'p42-mock-app', name: 'P4.2 Mock Target', builtIn: false, baseUrl, headers: {} },
          compiledPlan: {
            executionContract: stopTestContract,
            journeys: [stopTestJourney],
            datasets: [
              {
                datasetKey: 'ds-stop-test',
                name: 'StopTest CSV',
                versionNumber: 1,
                columns: ['rowId'],
                allocationMode: 'sequential',
                exhaustionPolicy: 'stop_test',
                resolvedPath: stopTestCsv,
              },
            ],
          },
        },
        runDir: stopTestRunDir,
      });

      const stopTestExit = await stopTestHandle.completionPromise;
      const stopTestElapsedMs = Date.now() - t0;
      const stopTestReqs = receivedRequests.slice(reqStartIdx).filter((r) => r.url.startsWith('/api/row/'));
      const stopTestRowIds = stopTestReqs.map((r) => r.url.replace('/api/row/', ''));

      assert.equal(stopTestExit.exitCode, 0, 'JMeter stop_test run should exit cleanly with code 0');
      assert.equal(
        stopTestRowIds.some((id) => id.includes('EOF') || id.includes('%3CEOF%3E')),
        false,
        `stop_test must NEVER transmit <EOF> requests; observed: ${JSON.stringify(stopTestRowIds)}`
      );
      const validRows = new Set(['ROW-1', 'ROW-2', 'ROW-3', 'ROW-4', 'ROW-5', 'ROW-6']);
      assert.ok(
        stopTestRowIds.every((id) => validRows.has(id)),
        `stop_test must only transmit valid CSV rows; observed: ${JSON.stringify(stopTestRowIds)}`
      );
      assert.equal(
        new Set(stopTestRowIds).size,
        stopTestRowIds.length,
        `stop_test must not recycle or duplicate rows; observed: ${JSON.stringify(stopTestRowIds)}`
      );
      assert.ok(
        stopTestReqs.length >= 4 && stopTestReqs.length <= 6,
        `stop_test must execute across all 4 active VUs and halt ALL VUs + Stage 2 immediately upon EOF (expected 4..6 valid rows, observed ${stopTestReqs.length}: ${JSON.stringify(stopTestRowIds)})`
      );
      assert.ok(
        stopTestElapsedMs < 15000,
        `stop_test must terminate the entire 25s multi-stage test early upon EOF (elapsed=${stopTestElapsedMs}ms)`
      );

      // --- Part B: stop_thread across 2 VUs x 2 stages in per_vu mode (proves thread-scoped stop) ---
      const stopThreadCsv = path.join(tempRoot, 'exhaust-stop-thread.csv');
      fs.writeFileSync(stopThreadCsv, 'rowId\nTH-A\nTH-B\n', 'utf8');

      const stopThreadWl = createWorkloadDefinition({
        name: 'Multi-VU Stop-Thread Exhaustion Proof',
        pattern: 'custom',
        loadModel: 'vu',
        thinkTimeMs: 50,
        stages: [
          { stageId: 'th1', name: 'Stage 1', durationSeconds: 3, rampUpSeconds: 0, targetVus: 2, executionOrder: 1 },
          { stageId: 'th2', name: 'Stage 2', durationSeconds: 3, rampUpSeconds: 0, targetVus: 2, executionOrder: 2 },
        ],
      });
      const stopThreadContract = buildExecutionContract({
        runId: 'p42-real-stop-thread-01',
        application: { id: 'p42-mock-app', name: 'P4.2 Mock Target', builtIn: false },
        environment: { id: 'p42-mock-app-default', name: 'default', baseUrl },
        workloadDefinition: stopThreadWl.definition,
        workloadVersion: 1,
        journeys: [stopTestJourney],
        datasets: [
          { datasetId: 202, datasetKey: 'ds-stop-thread', name: 'StopThread CSV', versionNumber: 1, allocationMode: 'per_vu', exhaustionPolicy: 'stop_thread' },
        ],
        effectivePolicy: stopThreadWl.effectivePolicy,
      });

      const thStartIdx = receivedRequests.length;
      const stopThreadRunDir = path.join(tempRoot, 'results', 'p42-real-stop-thread-01');
      const stopThreadHandle = await launchJMeterRun({
        runId: 'p42-real-stop-thread-01',
        scenario: { id: 'load', testType: 'load', planFile: 'load-test.jmx', weights: {} },
        params: {
          users: 2,
          rampUp: 0,
          duration: 6,
          thinkTimeMs: 50,
          targetApp: { id: 'p42-mock-app', name: 'P4.2 Mock Target', builtIn: false, baseUrl, headers: {} },
          compiledPlan: {
            executionContract: stopThreadContract,
            journeys: [stopTestJourney],
            datasets: [
              {
                datasetKey: 'ds-stop-thread',
                name: 'StopThread CSV',
                versionNumber: 1,
                columns: ['rowId'],
                allocationMode: 'per_vu',
                exhaustionPolicy: 'stop_thread',
                resolvedPath: stopThreadCsv,
              },
            ],
          },
        },
        runDir: stopThreadRunDir,
      });

      const stopThreadExit = await stopThreadHandle.completionPromise;
      const stopThreadReqs = receivedRequests.slice(thStartIdx).filter((r) => r.url.startsWith('/api/row/'));
      const stopThreadRowIds = stopThreadReqs.map((r) => r.url.replace('/api/row/', ''));

      assert.equal(stopThreadExit.exitCode, 0, 'JMeter stop_thread run should exit cleanly with code 0');
      assert.equal(
        stopThreadRowIds.some((id) => id.includes('EOF') || id.includes('%3CEOF%3E')),
        false,
        `stop_thread must NEVER transmit <EOF> requests; observed: ${JSON.stringify(stopThreadRowIds)}`
      );
      // 2 VUs * 2 rows in Stage 1 (4) + 2 VUs * 2 rows in Stage 2 (4) = 8 total requests!
      assert.equal(
        stopThreadReqs.length,
        8,
        `stop_thread must only stop exhausted threads so all 2 VUs x 2 stages x 2 rows = 8 requests complete; observed ${stopThreadReqs.length}`
      );
    });
  }
);
