const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const request = require('supertest');

const app = require('../../src/app');
const { PedpDogStatsD, sanitizeTagValue } = require('../../src/monitoring/dogstatsd');
const { getTracerStatus } = require('../../src/monitoring/tracer');
const { loadAndValidateDashboard } = require('../../../monitoring/datadog/import-dashboard');

describe('Datadog Observability & Local Fallback (Sprint 3)', () => {
  it('defaults safely to local-fallback mode when DD_API_KEY is unset', () => {
    const client = new PedpDogStatsD({
      dogstatsdEnabled: false,
      env: 'performance-demo',
      app: 'sample-billing',
      service: 'pedp-billing-api',
      version: '1.0.0',
    });

    client.recordHttpRequest({
      endpoint: 'GET /api/claims',
      method: 'GET',
      statusCode: 200,
      durationMs: 14.5,
      activeConnections: 3,
      testType: 'load',
      scenario: 'billing-workflow',
    });

    const status = client.getStatus();
    assert.equal(status.enabled, false);
    assert.equal(status.mode, 'local-fallback');
    assert.equal(status.transportErrors, 0);
    assert.equal(status.emittedCount, 3);
    assert.ok(status.globalTags.includes('environment:performance-demo'));
    assert.ok(status.globalTags.includes('application:sample-billing'));
  });

  it('emits structured HTTP, DB, pool, and runtime metrics with consistent tags when enabled', () => {
    const calls = [];
    const mockTransport = {
      increment: (m, v, tags) => calls.push({ type: 'increment', m, v, tags }),
      histogram: (m, v, tags) => calls.push({ type: 'histogram', m, v, tags }),
      gauge: (m, v, tags) => calls.push({ type: 'gauge', m, v, tags }),
      close: (cb) => cb && cb(),
    };

    const client = new PedpDogStatsD({
      dogstatsdEnabled: true,
      client: mockTransport,
      env: 'performance-demo',
      app: 'sample-billing',
      service: 'pedp-billing-api',
      version: '1.0.0',
    });

    client.recordHttpRequest({
      endpoint: 'POST /api/payments',
      method: 'POST',
      statusCode: 500,
      durationMs: 42.3,
      activeConnections: 5,
      testType: 'stress',
      scenario: 'billing-workflow',
    });

    client.recordDbQuery({ durationMs: 8.7, isError: false, operation: 'select' });
    client.recordDbPool({ totalCount: 10, idleCount: 6, waitingCount: 0 });
    client.recordRuntimeStats({ rssMb: 95.4, heapUsedMb: 42.1, cpuPercent: 18.5 });

    assert.equal(client.getStatus().enabled, true);
    assert.equal(client.getStatus().mode, 'dogstatsd-udp');

    const reqCountCall = calls.find((c) => c.m === 'http.requests.count');
    assert.ok(reqCountCall, 'Expected http.requests.count metric');
    assert.ok(reqCountCall.tags.includes('test_type:stress'));
    assert.ok(reqCountCall.tags.includes('scenario:billing-workflow'));
    assert.ok(reqCountCall.tags.includes('status_code:500'));

    assert.ok(calls.some((c) => c.m === 'http.errors.count'), 'Expected error metric for HTTP 500');
    assert.ok(calls.some((c) => c.m === 'db.query.duration_ms'), 'Expected DB query latency metric');
    assert.ok(calls.some((c) => c.m === 'db.pool.waiting'), 'Expected DB pool gauge');
    assert.ok(calls.some((c) => c.m === 'process.cpu.percent'), 'Expected process CPU gauge');
  });

  it('sanitizes tag values safely', () => {
    assert.equal(sanitizeTagValue('GET /api/claims/:id'), 'get_/api/claims/:id');
    assert.equal(sanitizeTagValue(''), 'unknown');
  });

  it('GET /api/metrics returns Datadog APM & DogStatsD observability metadata without exposing secrets', async () => {
    const res = await request(app)
      .get('/api/metrics')
      .set('X-PEDP-Scenario', 'billing-workflow')
      .set('X-PEDP-Test-Type', 'load');

    assert.equal(res.status, 200);
    const dd = res.body.monitoring.datadog;
    assert.ok(dd, 'Expected monitoring.datadog block');
    assert.equal(dd.tags.environment, 'performance-demo');
    assert.equal(dd.tags.application, 'sample-billing');
    assert.ok(dd.apm && typeof dd.apm.enabled === 'boolean');
    assert.ok(dd.dogstatsd && typeof dd.dogstatsd.emittedCount === 'number');
    assert.equal(dd.apiKey, undefined, 'Must never expose apiKey field');
    assert.equal(typeof res.body.process.cpu.percent, 'number');
    assert.equal(typeof res.body.process.memory.systemUsedPercent, 'number');

    const tracerStatus = getTracerStatus();
    assert.equal(typeof tracerStatus.enabled, 'boolean');
  });

  it('validates Datadog dashboard JSON and Agent configs with zero hardcoded secrets', () => {
    const { dashboard, groupCount, widgetCount, templateVarCount } = loadAndValidateDashboard();
    assert.equal(groupCount, 4);
    assert.ok(widgetCount >= 12);
    assert.ok(templateVarCount >= 4);

    const dashboardRaw = JSON.stringify(dashboard);
    assert.ok(dashboardRaw.includes('jmeter.response_time.p95'));
    assert.ok(dashboardRaw.includes('pedp.http.request.duration_ms'));
    assert.ok(dashboardRaw.includes('pedp.db.query.duration_ms'));
    assert.ok(dashboardRaw.includes('docker.cpu.usage'));

    const agentYaml = fs.readFileSync(
      path.resolve(__dirname, '../../../monitoring/datadog/datadog.yaml'),
      'utf8'
    );
    assert.ok(agentYaml.includes('environment:performance-demo'));
    assert.ok(agentYaml.includes('application:sample-billing'));
    assert.ok(!/api_key:\s*[a-f0-9]{20,}/i.test(agentYaml), 'datadog.yaml must not contain literal API key');

    const pgYaml = fs.readFileSync(
      path.resolve(__dirname, '../../../monitoring/datadog/conf.d/postgres.d/conf.yaml'),
      'utf8'
    );
    assert.ok(pgYaml.includes('%%env_POSTGRES_USER%%'));
    assert.ok(pgYaml.includes('%%env_POSTGRES_PASSWORD%%'));
  });
});
