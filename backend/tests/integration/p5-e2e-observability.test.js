/**
 * PEDP P5 — End-to-End Observability, Run Correlation, Baseline Comparison & Provider-Failure Resilience Test
 *
 * Exercises the complete 12-step P5 user journey against real PostgreSQL 16 + Express API
 * + deterministic mocked Datadog responses:
 *   1. Register Datadog provider
 *   2. Map sample-billing application + environment to Datadog service/infra/DB/runtime
 *   3. Execute Baseline PEDP workload run through testExecutionService (authoritative manager)
 *   4. Collect & correlate healthy baseline telemetry
 *   5. Execute Degraded PEDP workload run & collect correlated telemetry + traces + bottleneck indicators
 *   6. Retrieve correlated shared timeline (/runs/:runId/metrics) aligning JMeter + APM + Infra + DB + Runtime
 *   7. Compare Current vs Baseline run (/runs/:runId/summary?baselineRunId=...)
 *   8. Retrieve normalized distributed traces (/runs/:runId/traces) with Datadog deep links
 *   9. Retrieve historical application summary (/applications/:applicationId/summary)
 *  10. Simulate total Datadog provider outage and verify JMeter execution STILL finishes COMPLETED!
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Pool } = require('pg');
const request = require('supertest');

const app = require('../../src/app');
const config = require('../../src/config/env');
const db = require('../../src/db/pool');
const { runMigrations } = require('../../src/db/migrate');
const { setDbPersistenceEnabled, setWorkerId } = require('../../src/persistence/persistenceState');
const testService = require('../../src/services/testExecutionService');
const observabilityService = require('../../src/observability/observabilityService');

const ADMIN_TOKEN = config.security.adminApiToken;

const PG_CONFIG = {
  host: process.env.PEDP_TEST_PG_HOST || '127.0.0.1',
  port: Number(process.env.PEDP_TEST_PG_PORT || process.env.POSTGRES_PORT || 5439),
  database: process.env.PEDP_TEST_PG_DB || 'pedp_p5_e2e_test',
  user: process.env.PEDP_TEST_PG_USER || 'pedp_user',
  password: process.env.PEDP_TEST_PG_PASSWORD || 'pedp_local_dev_password',
  max: 15,
  connectionTimeoutMillis: 3000,
};

function makeJtl(baseTs, elapsedMs, failSecond = false) {
  return [
    'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads',
    `${baseTs},${elapsedMs},GET /api/claims,200,OK,vu-1,text,true,,512,64,5,5`,
    `${baseTs + 2000},${elapsedMs + 40},POST /api/payments,${failSecond ? '503' : '200'},${failSecond ? 'Unavailable' : 'OK'},vu-1,text,${failSecond ? 'false' : 'true'},${failSecond ? 'HTTP 503' : ''},512,64,5,5`,
  ].join('\n');
}

function createMockSpawn(elapsedMs, failSecond = false) {
  return (_bin, args) => {
    const child = new EventEmitter();
    child.pid = 75000 + Math.floor(Math.random() * 5000);
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    const jtlIdx = args.indexOf('-l');
    const htmlIdx = args.indexOf('-o');
    const jtlPath = jtlIdx >= 0 ? args[jtlIdx + 1] : null;
    const htmlDir = htmlIdx >= 0 ? args[htmlIdx + 1] : null;
    setTimeout(() => {
      if (jtlPath) {
        fs.mkdirSync(path.dirname(jtlPath), { recursive: true });
        fs.writeFileSync(jtlPath, makeJtl(Date.now() - 3000, elapsedMs, failSecond), 'utf8');
      }
      if (htmlDir) {
        fs.mkdirSync(htmlDir, { recursive: true });
        fs.writeFileSync(path.join(htmlDir, 'index.html'), '<html><body>JMeter Report</body></html>');
        fs.writeFileSync(path.join(htmlDir, 'statistics.json'), JSON.stringify({ Total: { sampleCount: 2 } }));
      }
      child.emit('close', 0, null);
    }, 35);
    return child;
  };
}

function createMockDatadogFetch({ degraded = false, failCompletely = false, runIdTag = null } = {}) {
  return async (url) => {
    if (failCompletely) {
      return {
        ok: false,
        status: 500,
        headers: { get: () => null },
        text: async () => JSON.stringify({ errors: ['Datadog outage'] }),
      };
    }
    const now = Date.now();
    if (url.includes('/api/v1/validate')) {
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ valid: true }) };
    }
    if (url.includes('/api/v2/spans/events/search')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () =>
          JSON.stringify({
            data: [
              {
                id: 'sp-e2e-1',
                attributes: {
                  trace_id: degraded ? 'tr-degraded-01' : 'tr-baseline-01',
                  span_id: 'sp-001',
                  service: 'pedp-billing-api',
                  env: 'performance-demo',
                  operation_name: 'express.request',
                  resource_name: 'POST /api/payments',
                  start_timestamp: new Date(now - 2000).toISOString(),
                  duration: degraded ? 1420_000_000 : 110_000_000,
                  status: degraded ? 'error' : 'ok',
                  custom: {
                    http: { method: 'POST', status_code: degraded ? '503' : '200' },
                    pedp: { test_run_id: runIdTag || 'unknown' },
                  },
                },
              },
            ],
          }),
      };
    }
    const q = new URL(url).searchParams.get('query') || '';
    const tags = ['service:pedp-billing-api', 'env:performance-demo', ...(runIdTag ? [`pedp_run_id:${runIdTag}`] : [])];
    const mkSeries = (val, unit = null) => ({
      series: [
        {
          tag_set: tags,
          ...(unit ? { unit: [{ short_name: unit }] } : {}),
          pointlist: [
            [now - 4000, val],
            [now - 2000, val],
          ],
        },
      ],
    });

    let payload = { series: [] };
    if (q.includes('p95:trace.http.request.duration')) payload = mkSeries(degraded ? 1.45 : 0.12, 's');
    else if (q.includes('trace.http.request.hits')) payload = mkSeries(degraded ? 35 : 80);
    else if (q.includes('trace.http.request.errors_pct') || q.includes('100 * sum:trace.http.request.errors')) payload = mkSeries(degraded ? 8.5 : 0.0);
    else if (q.includes('system.cpu.user')) payload = mkSeries(degraded ? 94.5 : 32.0);
    else if (q.includes('system.mem.pct_usable')) payload = mkSeries(degraded ? 86.0 : 48.0);
    else if (q.includes('postgresql.connections.wait_time')) payload = mkSeries(degraded ? 310 : 2);
    else if (q.includes('postgresql.connections')) payload = mkSeries(degraded ? 19 : 5);
    else if (q.includes('postgresql.percent_usage_connections')) payload = mkSeries(degraded ? 0.96 : 0.25);
    else if (q.includes('postgresql.queries.time')) payload = mkSeries(degraded ? 340 : 18);
    else if (q.includes('runtime.node.event_loop.delay.avg')) payload = mkSeries(degraded ? 275 : 4.2);
    else if (q.includes('runtime.node.mem.heap_used')) payload = mkSeries(degraded ? 240 * 1024 * 1024 : 95 * 1024 * 1024);

    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(payload) };
  };
}

async function waitForRunTerminal(runId, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await request(app).get(`/api/tests/runs/${encodeURIComponent(runId)}`);
    if (res.status === 200 && ['COMPLETED', 'FAILED', 'CANCELLED'].includes(res.body.data.status)) {
      return res.body.data;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Run ${runId} did not finish within ${timeoutMs}ms`);
}

describe('P5 End-to-End Correlated Observability, Baseline Comparison & Provider-Failure Resilience', () => {
  let pool;
  let tempResultsDir;
  let savedResultsDir;

  before(async () => {
    pool = new Pool(PG_CONFIG);
    await pool.query('SELECT 1');
    await runMigrations({ pool });
    db.setPool(pool);
    setDbPersistenceEnabled(true);
    setWorkerId('p5-e2e-worker');

    tempResultsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pedp-p5-e2e-'));
    savedResultsDir = process.env.JMETER_RESULTS_DIR;
    process.env.JMETER_RESULTS_DIR = tempResultsDir;
    testService.resetStateForTesting();
    observabilityService.resetForTesting();
  });

  after(async () => {
    await observabilityService.shutdownObservability();
    testService.resetStateForTesting();
    setDbPersistenceEnabled(false);
    if (savedResultsDir === undefined) delete process.env.JMETER_RESULTS_DIR;
    else process.env.JMETER_RESULTS_DIR = savedResultsDir;
    if (tempResultsDir && fs.existsSync(tempResultsDir)) {
      fs.rmSync(tempResultsDir, { recursive: true, force: true });
    }
    if (pool) await pool.end();
  });

  it('Executes full E2E observability flow, baseline comparison, trace inspection, and proves provider outage never fails JMeter run', async () => {
    // 1. Register Datadog Provider
    const provRes = await request(app)
      .post('/api/observability/providers')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        providerKey: 'dd-e2e',
        providerType: 'datadog',
        displayName: 'Datadog E2E',
        site: 'datadoghq.com',
        credentials: { apiKey: 'e2e-secret-api-key-001', appKey: 'e2e-secret-app-key-001' },
      });
    assert.equal(provRes.status, 201);

    // 2. Map sample-billing application + environment to Datadog service
    const mapRes = await request(app)
      .post('/api/observability/mappings')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        mappingKey: 'sample-billing-e2e-map',
        providerKey: 'dd-e2e',
        applicationId: 'sample-billing',
        environmentId: 'sample-billing-default',
        providerService: 'pedp-billing-api',
        providerEnv: 'performance-demo',
        infraEntities: [{ type: 'host', name: 'billing-node-1' }],
        dbConfig: { engine: 'postgresql', targetDbInstance: 'billing-app-pg' },
        runtimeConfig: { runtime: 'nodejs', instrumented: true },
      });
    assert.equal(mapRes.status, 201);
    const mapping = mapRes.body.data;

    // 3. Execute Baseline PEDP run via authoritative testExecutionService (auto-collects telemetry via lifecycle hook!)
    let baselineRunIdRef = null;
    const baselineStart = await testService.startManagedRunAsync(
      { scenario: 'smoke', appId: 'sample-billing', users: 5, rampUpSec: 2, durationSec: 10 },
      {
        spawnImpl: createMockSpawn(115, false),
        progressPollMs: 0,
        observabilityOptions: {
          fetchImpl: (url, init) =>
            createMockDatadogFetch({ degraded: false, runIdTag: baselineRunIdRef })(url, init),
          obsConfigOverrides: { retryCount: 0, persistTraces: true },
          pool,
        },
      }
    );
    baselineRunIdRef = baselineStart.runId;
    const baselineRun = await waitForRunTerminal(baselineStart.runId);
    assert.equal(baselineRun.status, 'COMPLETED');

    // Wait briefly for the automatic lifecycle_complete collection to finish (or verify via API)
    let baseStatus = null;
    for (let i = 0; i < 40; i++) {
      const stRes = await request(app).get(
        `/api/observability/runs/${encodeURIComponent(baselineRun.runId)}/collection-status`
      );
      if (stRes.body.data?.latest?.status === 'COMPLETED') {
        baseStatus = stRes.body.data.latest;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(baseStatus, 'Automatic lifecycle_complete telemetry collection should complete for baseline run');
    assert.equal(baseStatus.correlationLevel, 'exact');

    // 4. Execute Degraded Current PEDP run (also auto-collects via lifecycle hook!)
    let currentRunIdRef = null;
    const currentStart = await testService.startManagedRunAsync(
      { scenario: 'smoke', appId: 'sample-billing', users: 5, rampUpSec: 2, durationSec: 10 },
      {
        spawnImpl: createMockSpawn(1350, true),
        progressPollMs: 0,
        observabilityOptions: {
          fetchImpl: (url, init) =>
            createMockDatadogFetch({ degraded: true, runIdTag: currentRunIdRef })(url, init),
          obsConfigOverrides: { retryCount: 0, persistTraces: true },
          pool,
        },
      }
    );
    currentRunIdRef = currentStart.runId;
    const currentRun = await waitForRunTerminal(currentStart.runId);
    assert.equal(currentRun.status, 'COMPLETED');

    let currStatus = null;
    for (let i = 0; i < 40; i++) {
      const stRes = await request(app).get(
        `/api/observability/runs/${encodeURIComponent(currentRun.runId)}/collection-status`
      );
      if (stRes.body.data?.latest?.status === 'COMPLETED') {
        currStatus = stRes.body.data.latest;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(currStatus, 'Automatic lifecycle_complete telemetry collection should complete for current run');

    // 5. Query shared correlated timeline (/runs/:runId/metrics)
    const metRes = await request(app).get(
      `/api/observability/runs/${encodeURIComponent(currentRun.runId)}/metrics`
    );
    assert.equal(metRes.status, 200);
    assert.ok(metRes.body.data.timeline.buckets.length > 0);
    assert.equal(metRes.body.data.correlation.level, 'exact');
    assert.ok(metRes.body.data.domainSeries.apm.length > 0);
    assert.ok(metRes.body.data.domainSeries.infrastructure.length > 0);
    assert.ok(metRes.body.data.domainSeries.database.length > 0);
    assert.ok(metRes.body.data.domainSeries.runtime.length > 0);

    // 6. Query run summary with Baseline vs Current Comparison (/runs/:runId/summary?baselineRunId=...)
    const sumRes = await request(app).get(
      `/api/observability/runs/${encodeURIComponent(currentRun.runId)}/summary?baselineRunId=${encodeURIComponent(baselineRun.runId)}`
    );
    assert.equal(sumRes.status, 200);
    const sumData = sumRes.body.data;
    assert.equal(sumData.comparison.baselineRunId, baselineRun.runId);
    assert.ok(sumData.comparison.deltas.appP95LatencyMs.delta > 1000);
    assert.ok(sumData.comparison.deltas.appCpuUtilizationPct.delta > 50);
    assert.ok(sumData.comparison.deltas.dbPoolUtilizationPct.delta > 60);
    assert.ok(
      sumData.bottleneckIndicators.some(
        (i) => i.id === 'db-connection-saturation' && i.classification === 'confirmed_bottleneck'
      )
    );

    // 7. Query normalized distributed traces (/runs/:runId/traces)
    const trRes = await request(app).get(
      `/api/observability/runs/${encodeURIComponent(currentRun.runId)}/traces?errorOnly=true`
    );
    assert.equal(trRes.status, 200);
    assert.equal(trRes.body.data.traces.length, 1);
    assert.equal(trRes.body.data.traces[0].traceId, 'tr-degraded-01');
    assert.ok(trRes.body.data.traces[0].providerUrl.includes('tr-degraded-01'));

    // 8. Query historical application summary (/applications/:applicationId/summary)
    const appSumRes = await request(app).get('/api/observability/applications/sample-billing/summary');
    assert.equal(appSumRes.status, 200);
    assert.equal(appSumRes.body.data.snapshotCount, 2);

    // 9. CRITICAL RESILIENCE CHECK: Total Datadog outage MUST NOT affect JMeter run COMPLETED status!
    const resilientStart = await testService.startManagedRunAsync(
      { scenario: 'smoke', appId: 'sample-billing', users: 5, rampUpSec: 2, durationSec: 10 },
      {
        spawnImpl: createMockSpawn(95, false),
        progressPollMs: 0,
        observabilityOptions: {
          fetchImpl: createMockDatadogFetch({ failCompletely: true }),
          obsConfigOverrides: { retryCount: 0 },
          pool,
        },
      }
    );
    const resilientRun = await waitForRunTerminal(resilientStart.runId);
    assert.equal(resilientRun.status, 'COMPLETED'); // JMeter execution outcome 100% unaffected!

    // Explicitly trigger failing collection to verify independent FAILED collection status
    const failCollect = await observabilityService.collectTelemetryForRun({
      runRecord: resilientRun,
      mapping,
      triggerSource: 'manual',
      includeTraces: true,
      fetchImpl: createMockDatadogFetch({ failCompletely: true }),
      obsConfigOverrides: { retryCount: 0 },
      pool,
      swallowErrors: true,
    });
    assert.equal(failCollect.status, 'FAILED');

    // Re-read perf_runs to prove JMeter run status remained COMPLETED
    const runCheck = await request(app).get(`/api/tests/runs/${encodeURIComponent(resilientRun.runId)}`);
    assert.equal(runCheck.body.data.status, 'COMPLETED');
  });
});
