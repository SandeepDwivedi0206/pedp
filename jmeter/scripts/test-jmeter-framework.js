const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { extractSummaryFromStatistics } = require('./validate-jtl');

const JMETER_DIR = path.resolve(__dirname, '..');
const TEST_PLANS_DIR = path.join(JMETER_DIR, 'test-plans');
const DATA_DIR = path.join(JMETER_DIR, 'data');

const EXPECTED_PLANS = [
  'smoke-test.jmx',
  'load-test.jmx',
  'stress-test.jmx',
  'spike-test.jmx',
  'endurance-test.jmx',
  'billing-workflow-test.jmx',
];

const REQUIRED_JMETER_COMPONENTS = [
  'HttpDefaultsGui',
  'HeaderManager',
  'CSVDataSet',
  'ResponseAssertion',
  'TransactionController',
  'ConstantTimer',
  'ThroughputController',
  'StatVisualizer',
  'SummaryReport',
  'org.datadog.jmeter.plugins.DatadogBackendClient',
];

test('all 6 required JMX test plans exist and contain required enterprise JMeter components', () => {
  for (const plan of EXPECTED_PLANS) {
    const filePath = path.join(TEST_PLANS_DIR, plan);
    assert.ok(fs.existsSync(filePath), `Missing JMX test plan: ${plan}`);

    const xml = fs.readFileSync(filePath, 'utf8');
    assert.ok(xml.startsWith('<?xml version="1.0"'), `${plan} must have valid XML header`);
    assert.ok(xml.includes('jmeter="5.6.3"'), `${plan} must target JMeter 5.6.3`);

    for (const component of REQUIRED_JMETER_COMPONENTS) {
      assert.ok(xml.includes(component), `${plan} is missing required component: ${component}`);
    }

    // Security check: Datadog API key must strictly use __P() expression, never a literal secret
    assert.ok(
      xml.includes('<stringProp name="Argument.value">${__P(DD_API_KEY,)}</stringProp>'),
      `${plan} must parameterize DD_API_KEY via __P()`
    );
    // All target connection settings must be parameterized
    assert.ok(xml.includes('${__P(TARGET_HOST,backend)}'), `${plan} must parameterize TARGET_HOST`);
    assert.ok(xml.includes('${__P(TARGET_PORT,3001)}'), `${plan} must parameterize TARGET_PORT`);
  }
});

test('stress-test.jmx includes multi-stage stepping and safety threshold guard', () => {
  const xml = fs.readFileSync(path.join(TEST_PLANS_DIR, 'stress-test.jmx'), 'utf8');
  assert.ok(xml.includes('Stress Stage 1'), 'Missing Stage 1');
  assert.ok(xml.includes('Stress Stage 4'), 'Missing Stage 4');
  assert.ok(xml.includes('Safety Threshold Guard'), 'Missing Safety Threshold Guard');
  assert.ok(xml.includes('MAX_ERROR_RATE_PCT'), 'Missing configurable MAX_ERROR_RATE_PCT');
});

test('synthetic CSV datasets exist and contain strictly fabricated identifiers', () => {
  const claimsCsv = fs.readFileSync(path.join(DATA_DIR, 'claims-lookup.csv'), 'utf8').trim().split('\n');
  assert.ok(claimsCsv.length >= 101, 'claims-lookup.csv must contain at least 100 synthetic rows');
  assert.ok(claimsCsv[0].startsWith('claimId,accountId,funderId'), 'claims-lookup.csv header mismatch');
  assert.ok(claimsCsv[1].startsWith('CLM-SYN-'), 'claims-lookup.csv must use synthetic CLM-SYN-* IDs');

  const payloadsCsv = fs.readFileSync(path.join(DATA_DIR, 'billing-payloads.csv'), 'utf8').trim().split('\n');
  assert.ok(payloadsCsv.length >= 101, 'billing-payloads.csv must contain at least 100 synthetic rows');
  assert.ok(payloadsCsv[1].startsWith('ACC-SYN-'), 'billing-payloads.csv must use synthetic ACC-SYN-* IDs');

  const filtersCsv = fs.readFileSync(path.join(DATA_DIR, 'report-filters.csv'), 'utf8').trim().split('\n');
  assert.ok(filtersCsv.length >= 21, 'report-filters.csv must contain at least 20 synthetic rows');
  assert.equal(filtersCsv[0], 'fromDate,toDate,funderId');
});

test('validate-jtl extractSummaryFromStatistics accurately transforms JMeter statistics.json', () => {
  const sampleStats = {
    Total: {
      sampleCount: 100,
      errorCount: 1,
      errorPct: 1.0,
      meanResTime: 12.345,
      minResTime: 2,
      maxResTime: 85,
      pct1ResTime: 22.1,
      pct2ResTime: 30.5,
      pct3ResTime: 78.9,
      throughput: 20.556,
      receivedKBytesPerSec: 120.4,
      sentKBytesPerSec: 15.2,
    },
    'GET /health': {
      sampleCount: 100,
      errorCount: 1,
      errorPct: 1.0,
      meanResTime: 12.345,
      minResTime: 2,
      maxResTime: 85,
      pct1ResTime: 22.1,
      pct2ResTime: 30.5,
      pct3ResTime: 78.9,
      throughput: 20.556,
    },
  };

  const summary = extractSummaryFromStatistics(sampleStats);
  assert.equal(summary.totalRequests, 100);
  assert.equal(summary.errorCount, 1);
  assert.equal(summary.errorRatePct, 1);
  assert.equal(summary.avgResponseTimeMs, 12.35);
  assert.equal(summary.p95ResponseTimeMs, 30.5);
  assert.equal(summary.throughputRps, 20.56);
  assert.equal(summary.endpoints['GET /health'].samples, 100);
});
