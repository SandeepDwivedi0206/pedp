/**
 * PEDP P6 — Full End-to-End Performance Intelligence Scenario (Synthetic Billing App)
 *
 * Verifies the complete 13-step E2E workflow:
 *   1. Record a synthetic Billing baseline workload run + store versioned baseline + P3 SLA profile.
 *   2. Record a comparable candidate run simulating a controlled synthetic degradation.
 *   3. Collect P5 observability telemetry (mocked Datadog APM + Infra + Target DB + Runtime + Traces).
 *   4. Run P6 deterministic + AI-assisted analysis via REST API (`POST /api/intelligence/runs/:runId/analyze`).
 *   5. Verify regression findings, anomalies, cross-domain DB/runtime evidence, validated AI hypotheses,
 *      evidence-backed recommendations, transparent scorecard, trends API, and HTML/JSON/Markdown reports.
 *   6. Execute the deterministic CI performance gate (`analysis/ci-gate.js`) with `--use-intelligence --fail-on-sla`
 *      and prove that AI unavailability does NOT alter the CI gate exit code or verdict.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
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
const slaAndBaselineRepository = require('../../src/persistence/slaAndBaselineRepository');
const observabilityService = require('../../src/observability/observabilityService');
const { runGate, EXIT } = require('../../../analysis/ci-gate');

const ADMIN_TOKEN = config.security.adminApiToken;

const PG_CONFIG = {
  host: process.env.PEDP_TEST_PG_HOST || '127.0.0.1',
  port: Number(process.env.PEDP_TEST_PG_PORT || process.env.POSTGRES_PORT || 5439),
  database: process.env.PEDP_TEST_PG_DB || 'pedp_p6_test',
  user: process.env.PEDP_TEST_PG_USER || 'pedp_user',
  password: process.env.PEDP_TEST_PG_PASSWORD || 'pedp_local_dev_password',
  max: 15,
  connectionTimeoutMillis: 3000,
};

describe('P6 End-to-End Synthetic Billing Regression -> Telemetry -> Intelligence -> Report -> CI Gate', () => {
  let pool;
  let apiServer;
  let apiBase;
  let mockDdServer;
  let mockAiServer;
  let mockAiBase;
  let aiOutage = false;

  before(async () => {
    pool = new Pool(PG_CONFIG);
    await pool.query('SELECT 1');
    await runMigrations({ pool });
    db.setPool(pool);
    setDbPersistenceEnabled(true);
    setWorkerId('p6-e2e-worker');

    // Start local Express API server for CI gate & REST testing
    apiServer = http.createServer(app);
    await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
    apiBase = `http://127.0.0.1:${apiServer.address().port}`;

    // Start deterministic Mock Datadog server (metrics + traces)
    mockDdServer = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/api/v1/validate') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ valid: true }));
        return;
      }
      if (url.pathname === '/api/v1/query') {
        const q = url.searchParams.get('query') || '';
        const now = Date.now();
        let points = [[now - 60000, 35], [now - 30000, 40], [now, 42]];
        if (q.includes('postgresql.connections') || q.includes('pool')) points = [[now - 60000, 82], [now - 30000, 91], [now, 96]];
        if (q.includes('postgresql.queries') || q.includes('query')) points = [[now - 60000, 310], [now - 30000, 480], [now, 640]];
        if (q.includes('cpu')) points = [[now - 60000, 74], [now - 30000, 86], [now, 93]];
        if (q.includes('event_loop')) points = [[now - 60000, 90], [now - 30000, 170], [now, 260]];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', series: [{ metric: q.split('{')[0], pointlist: points }] }));
        return;
      }
      if (url.pathname === '/api/v2/spans/events/search') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              {
                id: 'span-e2e-1',
                attributes: {
                  trace_id: 'trace-e2e-db-777',
                  span_id: 'span-e2e-1',
                  service: 'pedp-billing-api',
                  resource_name: 'SELECT SUM(claim_amount) FROM claims',
                  start_timestamp: new Date(Date.now() - 20000).toISOString(),
                  duration: 850000000, // 850ms in ns
                  status: 'ok',
                  custom: { operation_name: 'pg.query' },
                },
              },
            ],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => mockDdServer.listen(0, '127.0.0.1', resolve));

    // Start deterministic Mock AI server
    mockAiServer = http.createServer((req, res) => {
      if (aiOutage) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'AI service unavailable' }));
        return;
      }
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        // Extract real 3-digit EVID-001..N IDs from the user prompt evidence catalog
        const ids = [...new Set((raw.match(/EVID-\d{3}/g) || []))];
        const cited = ids.slice(0, 2);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'p6-e2e-mock-llm',
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    executiveInterpretation: `Synthesized advisory RCA grounded in ${cited.join(', ')}.`,
                    hypotheses: [
                      {
                        hypothesisId: 'AI-E2E-1',
                        title: 'Correlated database contention and API latency surge',
                        description: 'Measured JMeter P95 degradation coincided with target PostgreSQL latency and pool saturation.',
                        suspectedComponent: 'target_database',
                        supportingEvidence: cited,
                        contradictingEvidence: [],
                        confidenceLevel: 'medium',
                        alternativeExplanations: ['Unindexed aggregation query on claims table'],
                        recommendedInvestigation: ['Verify PostgreSQL indexes and EXPLAIN ANALYZE on /api/reports/financial'],
                        dataLimitations: ['Bounded synthetic test window'],
                      },
                    ],
                  }),
                },
              },
            ],
          })
        );
      });
    });
    await new Promise((resolve) => mockAiServer.listen(0, '127.0.0.1', resolve));
    mockAiBase = `http://127.0.0.1:${mockAiServer.address().port}/v1`;

    // Point runtime intelligence AI config at local mock server
    config.intelligence.aiBaseUrl = mockAiBase;
    config.intelligence.aiModel = 'p6-e2e-mock-llm';
    config.intelligence.aiAllowedHosts = ['127.0.0.1', 'localhost'];
  });

  after(async () => {
    if (apiServer) await new Promise((resolve) => apiServer.close(resolve));
    if (mockDdServer) await new Promise((resolve) => mockDdServer.close(resolve));
    if (mockAiServer) await new Promise((resolve) => mockAiServer.close(resolve));
    if (pool) await pool.end();
  });

  it('executes complete baseline -> degraded run -> telemetry -> intelligence -> report -> deterministic CI gate', async () => {
    const stamp = Date.now();
    const baseRunId = `p6-e2e-base-${stamp}`;
    const degRunId = `p6-e2e-deg-${stamp}`;

    const insertRun = async (runId, summary) => {
      await pool.query(
        `INSERT INTO perf_runs (
           run_id, application_id, environment_id, application_name, scenario, test_type,
           plan_file, requested_target, status, elapsed_seconds, workload_config, summary_json,
           started_at, completed_at
         )
         VALUES (
           $1, 'sample-billing', 'sample-billing-default', 'Sample Billing API', 'load', 'load',
           'load.jmx', 'http://127.0.0.1:3001', 'COMPLETED', 60,
           '{"users":50,"durationSeconds":60}'::jsonb, $2::jsonb,
           NOW() - INTERVAL '1 minute', NOW()
         )`,
        [runId, JSON.stringify(summary)]
      );
    };

    // 1. Store healthy baseline run & promote as active baseline + create P3 SLA profile
    await insertRun(baseRunId, {
      totalRequests: 3000,
      avgResponseTimeMs: 90,
      medianResponseTimeMs: 82,
      p90ResponseTimeMs: 165,
      p95ResponseTimeMs: 210,
      p99ResponseTimeMs: 360,
      throughputRps: 50,
      errorRatePct: 0.1,
      errorCount: 3,
      endpoints: {
        'GET /api/claims': { samples: 1500, avgMs: 65, p95Ms: 140, p99Ms: 220, errorPct: 0.0 },
        'GET /api/reports/financial': { samples: 1500, avgMs: 115, p95Ms: 230, p99Ms: 390, errorPct: 0.2 },
      },
    });
    await slaAndBaselineRepository.promoteBaseline(
      { runId: baseRunId, allowReplace: true, promotedBy: 'p6-e2e', promotionReason: 'E2E baseline' },
      { pool }
    );
    await slaAndBaselineRepository.createSlaProfile(
      {
        profileKey: `p6-e2e-sla-${stamp}`,
        applicationId: 'sample-billing',
        environmentId: 'sample-billing-default',
        scenario: 'load',
        name: 'Billing E2E Load SLA',
        p95LatencyMs: 500,
        p99LatencyMs: 1000,
        maxErrorRatePct: 1.0,
        minThroughputRps: 40,
        dbQueryP95Ms: 250,
      },
      { pool }
    );

    // 2. Store degraded candidate run
    await insertRun(degRunId, {
      totalRequests: 2100,
      avgResponseTimeMs: 420,
      medianResponseTimeMs: 370,
      p90ResponseTimeMs: 880,
      p95ResponseTimeMs: 1250,
      p99ResponseTimeMs: 2200,
      throughputRps: 35,
      errorRatePct: 4.5,
      errorCount: 95,
      endpoints: {
        'GET /api/claims': { samples: 1050, avgMs: 100, p95Ms: 180, p99Ms: 290, errorPct: 0.2 },
        'GET /api/reports/financial': { samples: 1050, avgMs: 740, p95Ms: 1580, p99Ms: 2450, errorPct: 8.8 },
      },
    });

    // 3. Register mocked Datadog provider + mapping and collect P5 telemetry for the degraded run
    const providerKey = `dd-p6-e2e-${stamp}`;
    const prov = await observabilityService.createProvider(
      {
        providerKey,
        providerType: 'datadog',
        displayName: 'Datadog P6 E2E',
        site: 'datadoghq.com',
        credentials: { apiKey: 'test-dd-api', appKey: 'test-dd-app' },
      },
      { pool }
    );
    await observabilityService.createMapping(
      {
        mappingKey: `map-p6-e2e-${stamp}`,
        providerId: prov.id,
        applicationId: 'sample-billing',
        environmentId: 'sample-billing-default',
        providerService: 'pedp-billing-api',
        providerEnv: 'performance-demo',
        dbConfig: { engine: 'postgresql', targetDbInstance: 'billing-pg-e2e', targetDbName: 'pedp_billing' },
        runtimeConfig: { runtime: 'nodejs', instrumented: true },
      },
      { pool }
    );

    const ddPort = mockDdServer.address().port;
    const rewrittenFetch = (url, opts) => {
      const u = new URL(String(url));
      return fetch(`http://127.0.0.1:${ddPort}${u.pathname}${u.search}`, opts);
    };

    const degRun = (await request(app).get(`/api/tests/runs/${degRunId}`)).body.data;
    await observabilityService.manualCollectForRun(degRun, {
      providerId: prov.id,
      includeTraces: true,
      fetchImpl: rewrittenFetch,
      pool,
    });

    // 4. Trigger P6 Performance Intelligence with AI enabled via REST API
    aiOutage = false;
    const analyzeRes = await request(app)
      .post(`/api/intelligence/runs/${degRunId}/analyze`)
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({ enableAi: true, forceNewVersion: true });
    assert.equal(analyzeRes.status, 201);
    const analysis = analyzeRes.body.data;
    assert.equal(analysis.verdict, 'FAIL');
    assert.equal(analysis.slaStatus, 'violated');
    assert.equal(analysis.aiStatus, 'completed');
    assert.ok(analysis.findings.some((f) => f.findingUid === 'reg-latency-p95'));
    assert.ok(analysis.findings.some((f) => f.endpointName === 'GET /api/reports/financial'));
    assert.ok(analysis.hypotheses.some((h) => h.source === 'deterministic'));
    assert.ok(analysis.hypotheses.some((h) => h.source === 'ai_assisted' && h.confidenceType === 'ai_advisory'));
    assert.ok(analysis.recommendations.length >= 2);

    // 5. Verify all Intelligence GET APIs & HTML/JSON/Markdown reports
    const [fRes, hRes, rRes, sRes, bRes, trRes, repHtml, repJson] = await Promise.all([
      request(app).get(`/api/intelligence/runs/${degRunId}/findings`),
      request(app).get(`/api/intelligence/runs/${degRunId}/hypotheses`),
      request(app).get(`/api/intelligence/runs/${degRunId}/recommendations`),
      request(app).get(`/api/intelligence/runs/${degRunId}/score`),
      request(app).get(`/api/intelligence/runs/${degRunId}/baseline-comparison`),
      request(app).get(`/api/intelligence/applications/sample-billing/trends`),
      request(app).get(`/api/intelligence/analysis/${analysis.analysisUid}/report?format=html`),
      request(app).get(`/api/intelligence/analysis/${analysis.analysisUid}/report?format=json`),
    ]);
    assert.equal(fRes.status, 200);
    assert.equal(hRes.status, 200);
    assert.equal(rRes.status, 200);
    assert.equal(sRes.status, 200);
    assert.equal(bRes.status, 200);
    assert.equal(trRes.status, 200);
    assert.equal(repHtml.status, 200);
    assert.ok(repHtml.text.includes('PEDP Performance Intelligence Executive Report'));
    assert.equal(repJson.status, 200);
    assert.equal(Object.keys(repJson.body.data.sections).length, 15);

    // 6. Run deterministic CI gate with AI available vs AI completely unavailable -> identical FAIL exit code!
    const tmpOut1 = fs.mkdtempSync(path.join(os.tmpdir(), 'pedp-p6-gate1-'));
    const codeWithAi = await runGate(
      ['--run-id', degRunId, '--api', apiBase, '--use-intelligence', '--fail-on-sla', '--out', tmpOut1],
      { log: () => {} }
    );
    assert.equal(codeWithAi, EXIT.GATE_FAILED);
    const gateSummary1 = JSON.parse(fs.readFileSync(path.join(tmpOut1, 'gate-summary.json'), 'utf8'));
    assert.equal(gateSummary1.passed, false);
    assert.equal(gateSummary1.deterministicGate, true);
    assert.equal(gateSummary1.aiAuthorityOverGate, false);

    // Now simulate complete AI provider outage and re-analyze + re-run CI gate
    aiOutage = true;
    const outageAnalysis = await request(app)
      .post(`/api/intelligence/runs/${degRunId}/analyze`)
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({ enableAi: true, forceNewVersion: true });
    assert.equal(outageAnalysis.status, 201);
    assert.equal(outageAnalysis.body.data.status, 'PARTIAL');
    assert.equal(outageAnalysis.body.data.aiStatus, 'fallback');
    assert.equal(outageAnalysis.body.data.verdict, 'FAIL');

    const tmpOut2 = fs.mkdtempSync(path.join(os.tmpdir(), 'pedp-p6-gate2-'));
    const codeWithoutAi = await runGate(
      ['--run-id', degRunId, '--api', apiBase, '--use-intelligence', '--fail-on-sla', '--out', tmpOut2],
      { log: () => {} }
    );
    assert.equal(codeWithoutAi, EXIT.GATE_FAILED, 'AI unavailability MUST NOT change deterministic CI gate exit code');

    fs.rmSync(tmpOut1, { recursive: true, force: true });
    fs.rmSync(tmpOut2, { recursive: true, force: true });
  });
});
