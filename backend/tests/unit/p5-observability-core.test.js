/**
 * PEDP P5 — Enterprise Observability Core Unit Tests
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

require('../../src/observability/providers/datadog/datadogProvider');
const {
  BaseObservabilityProvider,
  AVAILABILITY_STATES,
  CORRELATION_LEVELS,
  EVIDENCE_CLASSIFICATIONS,
} = require('../../src/observability/observabilityProvider');
const {
  registerProviderFactory,
  createProviderInstance,
  listRegisteredProviderTypes,
  unregisterProviderFactoryForTesting,
} = require('../../src/observability/observabilityRegistry');
const {
  validateProviderInput,
  validateMappingInput,
  validateCustomMetricQueries,
  validateTimeWindow,
} = require('../../src/observability/telemetryValidator');
const {
  normalizeTimestampUtc,
  convertUnit,
  normalizeMetricPoint,
  summarizeMetricSeries,
  normalizeTraceSpan,
} = require('../../src/observability/telemetryNormalizer');
const {
  computeExecutionWindows,
  evaluateRunCorrelation,
  classifyTraceCorrelation,
} = require('../../src/observability/runCorrelationService');
const { alignRunTimeline } = require('../../src/observability/telemetryTimeAligner');
const { analyzeBottleneckEvidence } = require('../../src/observability/bottleneckEvidenceService');
const { CircuitBreaker } = require('../../src/observability/providers/datadog/datadogClient');
const { sanitizeObservabilityMessage } = require('../../src/observability/observabilityErrors');
const {
  encryptProviderCredentials,
  resolveProviderCredentials,
  summarizeCredentialState,
} = require('../../src/observability/observabilityRepository');
const { NodeRuntimeMonitoringAgent } = require('../../src/observability/agent/nodeRuntimeAgent');

describe('P5 Enterprise Observability Core (Unit)', () => {
  it('1. Enforces extensible provider contract & registry without Datadog coupling', () => {
    const types = listRegisteredProviderTypes();
    assert.ok(types.some((t) => t.providerType === 'datadog'));

    class DummyPrometheusProvider extends BaseObservabilityProvider {
      async checkHealth() {
        return { healthy: true, status: 'healthy' };
      }
      async queryDomainMetrics() {
        return { metrics: [], availability: AVAILABILITY_STATES.AVAILABLE, errors: [] };
      }
    }

    registerProviderFactory('prometheus-test', (rec) => new DummyPrometheusProvider(rec), {
      displayName: 'Prometheus Test',
    });
    const inst = createProviderInstance({ providerKey: 'prom-1', providerType: 'prometheus-test' });
    assert.equal(inst.getProviderType(), 'prometheus-test');

    assert.throws(
      () => createProviderInstance({ providerKey: 'x', providerType: 'nonexistent' }),
      /Unsupported observability provider type/
    );
    unregisterProviderFactoryForTesting('prometheus-test');
  });

  it('2. Validates Datadog config, blocks SSRF baseUrl overrides, and blocks arbitrary raw query injection', () => {
    const valid = validateProviderInput({
      providerKey: 'dd-eu-1',
      providerType: 'datadog',
      displayName: 'Datadog EU',
      site: 'datadoghq.eu',
      credentials: { apiKey: 'env:DD_API_KEY', appKey: 'super-secret-app-key-12345' },
    });
    assert.equal(valid.baseUrl, 'https://api.datadoghq.eu');

    // SSRF protection: arbitrary baseUrl prohibited
    assert.throws(
      () =>
        validateProviderInput({
          providerKey: 'dd-evil',
          displayName: 'Evil',
          site: 'datadoghq.com',
          baseUrl: 'http://169.254.169.254/latest/meta-data',
          credentials: { apiKey: '1234567890', appKey: '1234567890' },
        }),
      /Invalid observability provider configuration/
    );

    // Unsupported site rejected
    assert.throws(
      () =>
        validateProviderInput({
          providerKey: 'dd-bad-site',
          displayName: 'Bad Site',
          site: 'evil.example.com',
          credentials: { apiKey: '1234567890', appKey: '1234567890' },
        }),
      /Invalid observability provider configuration/
    );

    // Arbitrary raw query injection blocked on customMetricQueries
    assert.throws(
      () =>
        validateCustomMetricQueries({
          'apm.latency.p95': 'avg:system.cpu{*} ; rm -rf /',
        }),
      /Invalid custom metric query overrides/
    );

    const safeOverride = validateCustomMetricQueries({
      'apm.latency.p95': { metric: 'pedp.http.request.duration_ms', aggregation: 'p95' },
    });
    assert.equal(safeOverride['apm.latency.p95'].metric, 'pedp.http.request.duration_ms');

    // Time window cap validation
    assert.throws(
      () => validateTimeWindow('2026-01-01T00:00:00Z', '2026-01-10T00:00:00Z', { maxQueryWindowSec: 3600 }),
      /exceeds maximum permitted query window/
    );
  });

  it('3. Encrypts provider secrets with AES-256-GCM, supports env refs, and redacts secrets from errors & trace attributes', () => {
    const encrypted = encryptProviderCredentials({
      apiKey: 'dd_live_secret_api_key_998877',
      appKey: 'env:PEDP_TEST_DD_APP_KEY',
    });
    assert.equal(encrypted.apiKey.__enc, 'v1');
    assert.ok(!JSON.stringify(encrypted).includes('dd_live_secret_api_key_998877'));
    assert.equal(encrypted.appKey.__env, 'env:PEDP_TEST_DD_APP_KEY');

    process.env.PEDP_TEST_DD_APP_KEY = 'resolved_env_app_key_5566';
    const resolved = resolveProviderCredentials(encrypted);
    assert.equal(resolved.apiKey, 'dd_live_secret_api_key_998877');
    assert.equal(resolved.appKey, 'resolved_env_app_key_5566');
    delete process.env.PEDP_TEST_DD_APP_KEY;

    const summary = summarizeCredentialState(encrypted);
    assert.equal(summary.apiKey.value, '[REDACTED]');
    assert.equal(summary.appKey.mode, 'env_reference');

    const redactedMsg = sanitizeObservabilityMessage(
      'Failed with DD-API-KEY=secret123 and api_key=abc999 and Bearer topsecret'
    );
    assert.ok(!redactedMsg.includes('secret123'));
    assert.ok(!redactedMsg.includes('abc999'));
    assert.ok(!redactedMsg.includes('topsecret'));

    // Trace normalization strips payloads, SQL literals & secrets
    const span = normalizeTraceSpan({
      traceId: 'trace-1',
      spanId: 'span-1',
      serviceName: 'pedp-billing-api',
      operationName: 'http.request',
      startTimestampUtc: '2026-12-17T10:00:00Z',
      duration: 45_000_000, // 45ms in ns
      attributes: {
        'http.method': 'POST',
        'http.status_code': '200',
        'request.body': '{"ssn":"123-45-6789"}',
        authorization: 'Bearer ultra-secret',
        'db.statement': "SELECT * FROM users WHERE password='raw'",
        'pedp.test_run_id': 'run-100',
      },
    });
    assert.equal(span.durationMs, 45);
    assert.equal(span.attributes['http.method'], 'POST');
    assert.equal(span.attributes['pedp.test_run_id'], 'run-100');
    assert.equal(span.attributes['request.body'], undefined);
    assert.equal(span.attributes.authorization, undefined);
    assert.equal(span.attributes['db.statement'], undefined);
  });

  it('4. Normalizes timestamps & units, distinguishes unavailable (null) from 0, and NEVER averages percentiles', () => {
    assert.equal(normalizeTimestampUtc(1767261600), '2026-01-01T10:00:00.000Z');
    assert.equal(normalizeTimestampUtc(1767261600000), '2026-01-01T10:00:00.000Z');
    assert.equal(convertUnit(0.25, 's', 'ms'), 250);
    assert.equal(convertUnit(52428800, 'bytes', 'MB'), 50);
    assert.equal(convertUnit(0.72, 'ratio', 'percent'), 72);

    // Zero is measured available; null is unavailable
    const zeroPt = normalizeMetricPoint({
      metricName: 'apm.error.rate',
      timestamp: '2026-12-17T10:00:00Z',
      value: 0,
    });
    assert.equal(zeroPt.value, 0);
    assert.equal(zeroPt.availability, AVAILABILITY_STATES.AVAILABLE);

    const missingPt = normalizeMetricPoint({
      metricName: 'apm.error.rate',
      timestamp: '2026-12-17T10:00:00Z',
      value: null,
    });
    assert.equal(missingPt.value, null);
    assert.equal(missingPt.availability, AVAILABILITY_STATES.UNAVAILABLE);

    const emptySummary = summarizeMetricSeries('infra.cpu.utilization', []);
    assert.equal(emptySummary.availability, AVAILABILITY_STATES.UNAVAILABLE);
    assert.equal(emptySummary.avg, null);
    assert.equal(emptySummary.max, null);

    // Percentile summary must NEVER set avg (never averages percentiles!)
    const p95Summary = summarizeMetricSeries('apm.latency.p95', [
      normalizeMetricPoint({ metricName: 'apm.latency.p95', timestamp: '2026-12-17T10:00:00Z', value: 120 }),
      normalizeMetricPoint({ metricName: 'apm.latency.p95', timestamp: '2026-12-17T10:00:10Z', value: 480 }),
    ]);
    assert.equal(p95Summary.isPercentile, true);
    assert.equal(p95Summary.avg, null);
    assert.equal(p95Summary.peak, 480);
    assert.equal(p95Summary.min, 120);
  });

  it('5. Computes UTC execution windows, classifies run correlation levels accurately, and aligns JMeter + telemetry onto one timeline', () => {
    const mapping = validateMappingInput({
      providerKey: 'dd-main',
      applicationId: 'sample-billing',
      environmentId: 'sample-billing-default',
      providerService: 'pedp-billing-api',
      providerEnv: 'performance-demo',
      infraEntities: [
        { type: 'host', name: 'api-1' },
        { type: 'container', name: 'billing-ctr-1' },
      ],
      dbConfig: { targetDbInstance: 'billing-pg-01' },
    });
    assert.equal(mapping.dbConfig.role, 'target_application_database');
    assert.equal(mapping.infraEntities.length, 2);

    const windows = computeExecutionWindows(
      {
        runId: 'load-20261217-01',
        startedAt: '2026-12-17T10:00:00.000Z',
        completedAt: '2026-12-17T10:02:00.000Z',
        executionContract: {
          workload: {
            warmUpSec: 20,
            coolDownSec: 10,
            stages: [
              { stageId: 's1', name: 'Ramp', executionOrder: 1, durationSec: 45, targetVus: 20 },
              { stageId: 's2', name: 'Peak', executionOrder: 2, durationSec: 45, targetVus: 50 },
            ],
          },
        },
      },
      mapping
    );
    assert.equal(windows.warmUp.durationSec, 20);
    assert.equal(windows.steadyState.durationSec, 90);
    assert.equal(windows.coolDown.durationSec, 10);
    assert.equal(windows.stages.length, 2);

    // Exact correlation when run_id tag matches
    const exactCorr = evaluateRunCorrelation({
      runId: 'load-20261217-01',
      mapping,
      executionWindows: windows,
      metrics: [
        normalizeMetricPoint({
          metricName: 'apm.latency.p95',
          timestamp: '2026-12-17T10:00:30Z',
          value: 320,
          dimensions: { pedp_run_id: 'load-20261217-01' },
        }),
      ],
    });
    assert.equal(exactCorr.level, CORRELATION_LEVELS.EXACT);
    assert.ok(exactCorr.confidence >= 0.95);

    // Strong mapping correlation when service+env mapping matches without explicit run tag
    const strongCorr = evaluateRunCorrelation({
      runId: 'load-20261217-01',
      mapping,
      executionWindows: windows,
      metrics: [
        normalizeMetricPoint({
          metricName: 'infra.cpu.utilization',
          timestamp: '2026-12-17T10:00:30Z',
          value: 68,
        }),
      ],
    });
    assert.equal(strongCorr.level, CORRELATION_LEVELS.STRONG_MAPPING);

    // Approximate correlation when no mapping exists
    const approxCorr = evaluateRunCorrelation({
      runId: 'load-20261217-01',
      mapping: null,
      executionWindows: windows,
      metrics: [
        normalizeMetricPoint({
          metricName: 'infra.cpu.utilization',
          timestamp: '2026-12-17T10:00:30Z',
          value: 68,
        }),
      ],
    });
    assert.equal(approxCorr.level, CORRELATION_LEVELS.APPROXIMATE_TIME_WINDOW);

    // Trace outside window is unavailable (never falsely attributed!)
    const outsideTraceCorr = classifyTraceCorrelation(
      { serviceName: 'pedp-billing-api', startTimestampUtc: '2026-12-17T12:00:00Z', attributes: {} },
      { runId: 'load-20261217-01', mapping, executionWindows: windows }
    );
    assert.equal(outsideTraceCorr, CORRELATION_LEVELS.UNAVAILABLE);

    // Shared timeline alignment preserves null gaps
    const timeline = alignRunTimeline({
      jtlTimeSeries: [
        { timestampMs: Date.parse('2026-12-17T10:00:30Z'), throughputRps: 42, p95ResponseTimeMs: 310, errorRatePct: 0.2, activeThreads: 20 },
      ],
      telemetryMetrics: [
        normalizeMetricPoint({ metricName: 'infra.cpu.utilization', timestamp: '2026-12-17T10:00:30Z', value: 78 }),
      ],
      executionWindows: windows,
      bucketSizeSec: 10,
    });
    const matched = timeline.buckets.find((b) => b.jmeterThroughputRps === 42);
    assert.ok(matched);
    assert.equal(matched.cpuUtilizationPct, 78);
    assert.equal(matched.dbActiveConnections, null); // Missing metric remains null, NOT 0!
    assert.equal(matched.phase, 'steady_state');
  });

  it('6. Transitions circuit breaker safely and classifies bottleneck evidence without confusing correlation with causation', () => {
    const cb = new CircuitBreaker({ threshold: 2, resetMs: 2000, providerKey: 'dd-cb' });
    assert.equal(cb.canRequest(1000), true);
    cb.recordFailure(new Error('timeout'), 1000);
    assert.equal(cb.getStatus(1000).state, 'CLOSED');
    cb.recordFailure(new Error('timeout'), 1100);
    assert.equal(cb.getStatus(1100).state, 'OPEN');
    assert.equal(cb.canRequest(2000), false);
    assert.equal(cb.canRequest(3500), true);
    assert.equal(cb.getStatus(3500).state, 'HALF_OPEN');
    cb.recordSuccess();
    assert.equal(cb.getStatus(3600).state, 'CLOSED');

    // Approximate time-window correlation alone must NEVER emit confirmed_bottleneck!
    const approxIndicators = analyzeBottleneckEvidence({
      runId: 'run-approx',
      jmeterSummary: { p95ResponseTimeMs: 1450, errorRatePct: 2.5 },
      metricSummaries: {
        'infra.cpu.utilization': { availability: 'available', max: 96, avg: 88 },
      },
      correlation: { level: CORRELATION_LEVELS.APPROXIMATE_TIME_WINDOW, confidence: 0.45 },
    });
    const cpuApprox = approxIndicators.find((i) => i.id === 'high-cpu-utilization');
    assert.equal(cpuApprox.classification, EVIDENCE_CLASSIFICATIONS.CORRELATION);

    // Strong correlation + DB saturation + wait time + elevated latency -> confirmed_bottleneck
    const confirmedIndicators = analyzeBottleneckEvidence({
      runId: 'run-strong',
      jmeterSummary: { p95ResponseTimeMs: 1650, errorRatePct: 0.4 },
      metricSummaries: {
        'db.pool.utilization': { availability: 'available', max: 98, avg: 91 },
        'db.pool.wait_time': { availability: 'available', max: 420, avg: 210 },
        'db.connections.active': { availability: 'available', max: 20, avg: 19 },
        'runtime.event_loop.lag': { availability: 'available', max: 290, avg: 180 },
      },
      correlation: { level: CORRELATION_LEVELS.EXACT, confidence: 0.98 },
    });
    assert.equal(
      confirmedIndicators.find((i) => i.id === 'db-connection-saturation').classification,
      EVIDENCE_CLASSIFICATIONS.CONFIRMED_BOTTLENECK
    );
    assert.equal(
      confirmedIndicators.find((i) => i.id === 'nodejs-event-loop-lag').classification,
      EVIDENCE_CLASSIFICATIONS.CONFIRMED_BOTTLENECK
    );

    // Optional lightweight Node.js runtime monitoring agent captures valid metrics without blocking
    const agent = new NodeRuntimeMonitoringAgent({ sampleIntervalMs: 60000 });
    agent.start();
    const rtSnap = agent.sampleNow();
    agent.stop();
    assert.equal(rtSnap.runtime, 'nodejs');
    assert.ok(rtSnap.heapUsedMb > 0);
    assert.ok(rtSnap.rssMb > 0);
    assert.ok(typeof rtSnap.eventLoopLagMs.mean === 'number');
  });
});
