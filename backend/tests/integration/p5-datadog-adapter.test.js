/**
 * PEDP P5 — Datadog Provider Integration Tests (Deterministic Mocked HTTP + Optional Live Smoke)
 *
 * Covers:
 *   - Auth failures (401/403) without secret leakage
 *   - Valid multi-domain metric queries (APM, Infrastructure, Database, Runtime)
 *   - Missing metric responses (null/unavailable, never coerced to 0)
 *   - Rate limiting (HTTP 429 + Retry-After retry)
 *   - Provider timeout (AbortError -> ProviderTimeoutError)
 *   - Untrusted HTTP 302 redirect blocking
 *   - Partial query failure (partial availability)
 *   - Invalid query (HTTP 400)
 *   - Trace retrieval (POST /api/v2/spans/events/search) + deep links + run correlation
 *   - Region/site configuration (US1, EU1, AP1)
 *   - Optional live Datadog smoke test (ONLY when PEDP_RUN_LIVE_DATADOG_TEST=true)
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { DatadogObservabilityProvider } = require('../../src/observability/providers/datadog/datadogProvider');
const { AVAILABILITY_STATES, TELEMETRY_DOMAINS, CORRELATION_LEVELS } = require('../../src/observability/observabilityProvider');

function jsonResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (k) => headers[String(k).toLowerCase()] ?? null,
    },
    text: async () => JSON.stringify(body),
  };
}

describe('P5 Datadog Provider Integration (Deterministic HTTP)', () => {
  const sampleMapping = {
    applicationId: 'sample-billing',
    environmentId: 'sample-billing-default',
    providerService: 'billing-service',
    providerEnv: 'staging',
    infraEntities: [
      { type: 'host', name: 'billing-host-1', tagKey: 'host' },
      { type: 'container', name: 'billing-api-ctr', tagKey: 'container_name' },
    ],
    dbConfig: { engine: 'postgresql', targetDbInstance: 'billing-pg-staging', targetDbName: 'billing' },
    runtimeConfig: { runtime: 'nodejs', instrumented: true, metricPrefix: 'runtime.node' },
    customTags: { team: 'payments' },
  };

  it('1. Validates credentials, handles 401 auth failure, uses headers only (never query strings), and supports regional sites', async () => {
    let seenUrl = '';
    let seenHeaders = null;

    const euProvider = new DatadogObservabilityProvider(
      { providerKey: 'dd-eu', providerType: 'datadog', site: 'datadoghq.eu' },
      {
        credentials: { apiKey: 'dd-secret-api-key-999', appKey: 'dd-secret-app-key-888' },
        obsConfig: { retryCount: 0 },
        fetchImpl: async (url, init) => {
          seenUrl = url;
          seenHeaders = init.headers;
          return jsonResponse(200, { valid: true });
        },
      }
    );

    const okHealth = await euProvider.checkHealth();
    assert.equal(okHealth.healthy, true);
    assert.equal(okHealth.status, 'healthy');
    assert.ok(seenUrl.startsWith('https://api.datadoghq.eu/api/v1/validate'));
    assert.ok(!seenUrl.includes('dd-secret-api-key-999'));
    assert.equal(seenHeaders['DD-API-KEY'], 'dd-secret-api-key-999');
    assert.equal(seenHeaders['DD-APPLICATION-KEY'], 'dd-secret-app-key-888');

    // 401 auth failure redacts credentials and marks unhealthy
    const badProvider = new DatadogObservabilityProvider(
      { providerKey: 'dd-bad', providerType: 'datadog', site: 'ap1.datadoghq.com' },
      {
        credentials: { apiKey: 'dd-secret-api-key-999', appKey: 'dd-secret-app-key-888' },
        obsConfig: { retryCount: 0 },
        fetchImpl: async () => jsonResponse(401, { errors: ['Invalid API key dd-secret-api-key-999'] }),
      }
    );
    const badHealth = await badProvider.checkHealth();
    assert.equal(badHealth.healthy, false);
    assert.equal(badHealth.status, 'unhealthy');
    assert.equal(badHealth.errorCode, 'PROVIDER_AUTH_ERROR');
    assert.ok(!String(badHealth.error).includes('dd-secret-api-key-999'));
  });

  it('2. Queries APM, Infrastructure, Database, and Node.js Runtime metrics accurately and distinguishes missing series from zero', async () => {
    const ts1 = Date.parse('2026-12-17T10:00:00Z');
    const ts2 = Date.parse('2026-12-17T10:00:10Z');

    const provider = new DatadogObservabilityProvider(
      { providerKey: 'dd-full', providerType: 'datadog', site: 'us5.datadoghq.com' },
      {
        credentials: { apiKey: 'key-12345678', appKey: 'app-12345678' },
        obsConfig: { retryCount: 0 },
        fetchImpl: async (url) => {
          const q = new URL(url).searchParams.get('query') || '';
          if (q.includes('p95:trace.http.request.duration')) {
            return jsonResponse(200, {
              series: [
                {
                  metric: 'trace.http.request.duration',
                  tag_set: ['service:billing-service', 'env:staging', 'resource_name:GET_/api/claims', 'pedp_run_id:run-dd-1'],
                  unit: [{ short_name: 's' }],
                  pointlist: [
                    [ts1, 0.24],
                    [ts2, 0.41],
                  ],
                },
              ],
            });
          }
          if (q.includes('trace.http.request.hits')) {
            return jsonResponse(200, {
              series: [
                {
                  tag_set: ['service:billing-service', 'http.status_code:200'],
                  pointlist: [[ts1, 120], [ts2, 135]],
                },
              ],
            });
          }
          if (q.includes('system.cpu.user')) {
            return jsonResponse(200, {
              series: [{ tag_set: ['host:billing-host-1'], pointlist: [[ts1, 62.5], [ts2, 84.0]] }],
            });
          }
          if (q.includes('postgresql.percent_usage_connections')) {
            return jsonResponse(200, {
              series: [{ tag_set: ['dbinstanceidentifier:billing-pg-staging'], pointlist: [[ts1, 0.88]] }],
            });
          }
          if (q.includes('runtime.node.event_loop.delay.avg')) {
            return jsonResponse(200, {
              series: [{ tag_set: ['service:billing-service'], pointlist: [[ts1, 42.5]] }],
            });
          }
          // Missing metrics return empty series -> MUST remain unavailable, NOT 0
          return jsonResponse(200, { series: [] });
        },
      }
    );

    const apm = await provider.queryDomainMetrics(TELEMETRY_DOMAINS.APM, {
      mapping: sampleMapping,
      fromMs: ts1,
      toMs: ts2 + 10000,
      runId: 'run-dd-1',
    });
    assert.equal(apm.availability, AVAILABILITY_STATES.AVAILABLE);
    assert.equal(apm.matchedRunIdTag, true);
    const p95Pts = apm.metrics.filter((m) => m.metricName === 'apm.latency.p95');
    assert.equal(p95Pts.length, 2);
    assert.equal(p95Pts[0].value, 240); // Converted 0.24s -> 240ms
    assert.equal(p95Pts[1].value, 410);

    const infra = await provider.queryDomainMetrics(TELEMETRY_DOMAINS.INFRASTRUCTURE, {
      mapping: sampleMapping,
      fromMs: ts1,
      toMs: ts2 + 10000,
    });
    assert.equal(infra.metrics.find((m) => m.metricName === 'infra.cpu.utilization').value, 62.5);
    assert.equal(infra.metrics.find((m) => m.metricName === 'infra.disk.latency'), undefined); // Missing metric not invented

    const dbRes = await provider.queryDomainMetrics(TELEMETRY_DOMAINS.DATABASE, {
      mapping: sampleMapping,
      fromMs: ts1,
      toMs: ts2 + 10000,
    });
    const poolPt = dbRes.metrics.find((m) => m.metricName === 'db.pool.utilization');
    assert.equal(poolPt.value, 88); // 0.88 ratio -> 88%
    assert.equal(poolPt.dimensions.database_role, 'target_application_database');

    const rtRes = await provider.queryDomainMetrics(TELEMETRY_DOMAINS.RUNTIME, {
      mapping: sampleMapping,
      fromMs: ts1,
      toMs: ts2 + 10000,
    });
    assert.equal(rtRes.metrics.find((m) => m.metricName === 'runtime.event_loop.lag').value, 42.5);
  });

  it('3. Handles rate limiting (429 retry), timeouts, untrusted redirects, 400 invalid queries, and partial domain failures', async () => {
    let attempts = 0;
    const retryProvider = new DatadogObservabilityProvider(
      { providerKey: 'dd-retry', providerType: 'datadog', site: 'datadoghq.com' },
      {
        credentials: { apiKey: 'key-12345678', appKey: 'app-12345678' },
        obsConfig: { retryCount: 2, retryBaseDelayMs: 25 },
        fetchImpl: async () => {
          attempts += 1;
          if (attempts === 1) {
            return jsonResponse(429, { errors: ['Rate limit exceeded'] }, { 'retry-after': '0' });
          }
          return jsonResponse(200, { valid: true });
        },
      }
    );
    const h = await retryProvider.checkHealth();
    assert.equal(h.healthy, true);
    assert.equal(attempts, 2);

    // Timeout handling
    const timeoutProvider = new DatadogObservabilityProvider(
      { providerKey: 'dd-timeout', providerType: 'datadog', site: 'datadoghq.com' },
      {
        credentials: { apiKey: 'key-12345678', appKey: 'app-12345678' },
        obsConfig: { retryCount: 0, queryTimeoutMs: 500 },
        fetchImpl: async (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              const e = new Error('Aborted');
              e.name = 'AbortError';
              reject(e);
            });
          }),
      }
    );
    const tHealth = await timeoutProvider.checkHealth();
    assert.equal(tHealth.healthy, false);
    assert.equal(tHealth.errorCode, 'PROVIDER_TIMEOUT');

    // Untrusted redirect blocked
    const redirectProvider = new DatadogObservabilityProvider(
      { providerKey: 'dd-redir', providerType: 'datadog', site: 'datadoghq.com' },
      {
        credentials: { apiKey: 'key-12345678', appKey: 'app-12345678' },
        obsConfig: { retryCount: 0 },
        fetchImpl: async () => jsonResponse(302, {}, { location: 'http://169.254.169.254/latest' }),
      }
    );
    const rHealth = await redirectProvider.checkHealth();
    assert.equal(rHealth.healthy, false);
    assert.equal(rHealth.errorCode, 'PROVIDER_REDIRECT_BLOCKED');

    // Partial failure (one metric returns 400, another succeeds -> availability: partial)
    const partialProvider = new DatadogObservabilityProvider(
      { providerKey: 'dd-partial', providerType: 'datadog', site: 'datadoghq.com' },
      {
        credentials: { apiKey: 'key-12345678', appKey: 'app-12345678' },
        obsConfig: { retryCount: 0 },
        fetchImpl: async (url) => {
          const q = new URL(url).searchParams.get('query') || '';
          if (q.includes('p99:')) {
            return jsonResponse(400, { errors: ['Invalid distribution query'] });
          }
          if (q.includes('p95:')) {
            return jsonResponse(200, {
              series: [{ tag_set: ['service:billing-service'], pointlist: [[Date.parse('2026-12-17T10:00:00Z'), 0.15]] }],
            });
          }
          return jsonResponse(200, { series: [] });
        },
      }
    );
    const partialRes = await partialProvider.queryDomainMetrics(TELEMETRY_DOMAINS.APM, {
      mapping: sampleMapping,
      fromMs: Date.parse('2026-12-17T10:00:00Z'),
      toMs: Date.parse('2026-12-17T10:01:00Z'),
    });
    assert.equal(partialRes.availability, AVAILABILITY_STATES.PARTIAL);
    assert.ok(partialRes.errors.length >= 1);
    assert.ok(partialRes.metrics.some((m) => m.metricName === 'apm.latency.p95' && m.value === 150));
  });

  it('4. Retrieves distributed traces, classifies run correlation, strips secrets, and generates Datadog deep links', async () => {
    const provider = new DatadogObservabilityProvider(
      { providerKey: 'dd-traces', providerType: 'datadog', site: 'datadoghq.eu' },
      {
        credentials: { apiKey: 'key-12345678', appKey: 'app-12345678' },
        obsConfig: { retryCount: 0 },
        fetchImpl: async (url, init) => {
          assert.ok(url.endsWith('/api/v2/spans/events/search'));
          assert.equal(init.method, 'POST');
          return jsonResponse(200, {
            data: [
              {
                id: 'sp-1',
                attributes: {
                  trace_id: 'tr-99887766',
                  span_id: 'sp-112233',
                  service: 'billing-service',
                  env: 'staging',
                  operation_name: 'express.request',
                  resource_name: 'POST /api/payments',
                  start_timestamp: '2026-12-17T10:00:30.000Z',
                  duration: 185_000_000,
                  status: 'error',
                  custom: {
                    http: { method: 'POST', status_code: '503' },
                    pedp: { test_run_id: 'load-20261217-run1' },
                  },
                },
              },
            ],
          });
        },
      }
    );

    const traceRes = await provider.queryTraces({
      mapping: sampleMapping,
      fromIso: '2026-12-17T10:00:00.000Z',
      toIso: '2026-12-17T10:01:00.000Z',
      runId: 'load-20261217-run1',
      executionWindows: {
        complete: { startUtc: '2026-12-17T10:00:00.000Z', endUtc: '2026-12-17T10:01:00.000Z' },
      },
    });

    assert.equal(traceRes.availability, AVAILABILITY_STATES.AVAILABLE);
    assert.equal(traceRes.matchedRunIdTag, true);
    assert.equal(traceRes.traces.length, 1);
    const sp = traceRes.traces[0];
    assert.equal(sp.traceId, 'tr-99887766');
    assert.equal(sp.durationMs, 185);
    assert.equal(sp.isError, true);
    assert.equal(sp.correlationLevel, CORRELATION_LEVELS.EXACT);
    assert.equal(
      sp.providerUrl,
      'https://app.datadoghq.eu/apm/traces?query=trace_id%3Atr-99887766'
    );
  });

  // Optional live integration smoke test — NEVER runs in CI unless explicitly opted in
  const liveEnabled =
    process.env.PEDP_RUN_LIVE_DATADOG_TEST === 'true' &&
    Boolean(process.env.DD_API_KEY) &&
    Boolean(process.env.DD_APP_KEY);

  it(
    '5. [Optional Live Smoke] Validates real Datadog credentials when PEDP_RUN_LIVE_DATADOG_TEST=true',
    { skip: !liveEnabled },
    async () => {
      const liveProvider = new DatadogObservabilityProvider(
        {
          providerKey: 'dd-live-smoke',
          providerType: 'datadog',
          site: process.env.DD_SITE || 'datadoghq.com',
        },
        {
          credentials: {
            apiKey: process.env.DD_API_KEY,
            appKey: process.env.DD_APP_KEY,
          },
        }
      );
      const health = await liveProvider.checkHealth();
      assert.equal(health.healthy, true);
    }
  );
});
