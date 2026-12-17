const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const app = require('../../src/app');
const config = require('../../src/config/env');

describe('Test Execution & History API (Sprint 4)', () => {
  it('GET /api/tests/scenarios returns all 6 allowlisted performance scenarios', async () => {
    const res = await request(app).get('/api/tests/scenarios');
    assert.equal(res.status, 200);
    assert.equal(res.body.data.length, 6);
    const ids = res.body.data.map((s) => s.id);
    assert.deepEqual(ids, ['smoke', 'load', 'stress', 'spike', 'endurance', 'billing-workflow']);
  });

  it('GET /api/tests/runs returns real JMeter runs discovered on disk', async () => {
    const res = await request(app).get('/api/tests/runs');
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body.data));
    assert.ok(res.body.total >= 1, 'Expected at least one real JMeter run from Sprint 2');
    const first = res.body.data[0];
    assert.ok(first.runId);
    assert.ok(first.summary && typeof first.summary.totalRequests === 'number');
  });

  it('GET /api/tests/runs/:runId returns JTL time-series data and rejects unsafe IDs', async () => {
    const listRes = await request(app).get('/api/tests/runs');
    const runId = listRes.body.data[0].runId;

    const detailRes = await request(app).get(`/api/tests/runs/${runId}`);
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.body.data.runId, runId);
    assert.ok(Array.isArray(detailRes.body.data.timeSeries));

    const badRes = await request(app).get('/api/tests/runs/bad..id$');
    assert.equal(badRes.status, 400);
  });

  it('GET /api/tests/compare calculates measured before/after deltas between two runs', async () => {
    const listRes = await request(app).get('/api/tests/runs');
    assert.ok(listRes.body.data.length >= 2);
    const [candidate, baseline] = listRes.body.data;

    const cmpRes = await request(app)
      .get('/api/tests/compare')
      .query({ baseline: baseline.runId, candidate: candidate.runId });

    assert.equal(cmpRes.status, 200);
    assert.equal(cmpRes.body.data.dataSource, 'measured-comparison');
    assert.equal(typeof cmpRes.body.data.deltas.p95ResponseTimeMs.diff, 'number');
    assert.equal(typeof cmpRes.body.data.deltas.throughputRps.percentChange, 'number');
  });

  it('POST /api/tests/runs enforces X-PEDP-Admin-Token and validates input bounds', async () => {
    const unauthRes = await request(app)
      .post('/api/tests/runs')
      .send({ scenario: 'smoke', users: 2, duration: 5 });
    assert.equal(unauthRes.status, 403);

    const badScenarioRes = await request(app)
      .post('/api/tests/runs')
      .set('X-PEDP-Admin-Token', config.security.adminApiToken)
      .send({ scenario: 'rm -rf /', users: 2, duration: 5 });
    assert.equal(badScenarioRes.status, 400);

    const auditRes = await request(app)
      .get('/api/tests/audit')
      .set('X-PEDP-Admin-Token', config.security.adminApiToken);
    assert.equal(auditRes.status, 200);
    assert.ok(auditRes.body.data.length >= 1, 'Expected denied unauthorized attempt in audit log');
  });

  it('GET /api/tests/runs/:runId/analysis evaluates run with configurable thresholds (Sprint 6)', async () => {
    const listRes = await request(app).get('/api/tests/runs');
    const runId = listRes.body.data[0].runId;

    const analysisRes = await request(app)
      .get(`/api/tests/runs/${runId}/analysis`)
      .query({ p95Ms: 5, includeInfra: 'false' });

    assert.equal(analysisRes.status, 200);
    assert.ok(['PASS', 'WARN', 'FAIL'].includes(analysisRes.body.data.verdict));
    assert.equal(analysisRes.body.data.thresholds.p95ResponseTimeMs, 5);
    assert.ok(Array.isArray(analysisRes.body.data.findings));
    assert.ok(Array.isArray(analysisRes.body.data.recommendations));
  });

  it('GET /api/tests/runs/:runId/analysis accepts requirements and baseline, rejects malformed input', async () => {
    const listRes = await request(app).get('/api/tests/runs');
    const [candidate, baseline] = listRes.body.data;
    const requirements = JSON.stringify([
      { id: 'REQ-01', description: 'Overall P95 under 1s', metric: 'p95ResponseTimeMs', target: 1000 },
    ]);

    const okRes = await request(app)
      .get(`/api/tests/runs/${candidate.runId}/analysis`)
      .query({ includeInfra: 'false', requirements, baseline: baseline.runId });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.data.requirementVerdicts.length, 1);
    assert.equal(okRes.body.data.requirementVerdicts[0].id, 'REQ-01');
    assert.equal(okRes.body.data.baselineComparison.baselineRunId, baseline.runId);

    const badJsonRes = await request(app)
      .get(`/api/tests/runs/${candidate.runId}/analysis`)
      .query({ includeInfra: 'false', requirements: 'not-json' });
    assert.equal(badJsonRes.status, 400);

    const badMetricRes = await request(app)
      .get(`/api/tests/runs/${candidate.runId}/analysis`)
      .query({ includeInfra: 'false', requirements: '[{"id":"R1","metric":"rm -rf","target":1}]' });
    assert.equal(badMetricRes.status, 400);

    const badToleranceRes = await request(app)
      .get(`/api/tests/runs/${candidate.runId}/analysis`)
      .query({ includeInfra: 'false', baselineTolerancePct: '500' });
    assert.equal(badToleranceRes.status, 400);
  });

  it('GET /api/tests/runs/:runId/report applies requirements to the exported JSON and HTML', async () => {
    const listRes = await request(app).get('/api/tests/runs');
    const [candidate, baseline] = listRes.body.data;
    const requirements = JSON.stringify([
      { id: 'REQ-01', description: 'Overall P95 under 1s', metric: 'p95ResponseTimeMs', target: 1000 },
    ]);

    const jsonRes = await request(app)
      .get(`/api/tests/runs/${candidate.runId}/report`)
      .query({ format: 'json', requirements, baseline: baseline.runId });
    assert.equal(jsonRes.status, 200);
    assert.equal(jsonRes.body.sections.requirementVerdicts.length, 1);

    const htmlRes = await request(app)
      .get(`/api/tests/runs/${candidate.runId}/report`)
      .query({ format: 'html', requirements });
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.text.includes('Requirement compliance'));
  });

  it('GET /api/tests/runs/:runId/report exports HTML, JSON, and CSV executive reports (Sprint 6)', async () => {
    const listRes = await request(app).get('/api/tests/runs');
    const [candidate, baseline] = listRes.body.data;

    const htmlRes = await request(app)
      .get(`/api/tests/runs/${candidate.runId}/report`)
      .query({ format: 'html', baseline: baseline.runId });
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers['content-type'], /text\/html/);
    assert.ok(htmlRes.text.includes('Performance Engineering Executive Report'));
    assert.ok(htmlRes.text.includes('13. Before-and-After Performance Comparison'));

    const jsonRes = await request(app)
      .get(`/api/tests/runs/${candidate.runId}/report`)
      .query({ format: 'json', download: '1' });
    assert.equal(jsonRes.status, 200);
    assert.match(jsonRes.headers['content-type'], /application\/json/);
    assert.match(jsonRes.headers['content-disposition'], /attachment/);
    assert.equal(jsonRes.body.reportVersion, '1.0.0');

    const csvRes = await request(app)
      .get(`/api/tests/runs/${candidate.runId}/report`)
      .query({ format: 'csv' });
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers['content-type'], /text\/csv/);
    assert.ok(csvRes.text.includes('RunId,Scenario,Verdict,Endpoint'));

    const badFormatRes = await request(app)
      .get(`/api/tests/runs/${candidate.runId}/report`)
      .query({ format: 'xlsx' });
    assert.equal(badFormatRes.status, 400);
  });
});
