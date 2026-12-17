const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const app = require('../../src/app');
const config = require('../../src/config/env');

// Shared authoritative modules
// eslint-disable-next-line import/no-dynamic-require, global-require
const {
  parseCsvLine,
  parseJtlContent,
  parseJtlFile,
  MEASUREMENT_UNITS,
} = require(path.join(config.jmeter.analysisDir, 'jtlNormalizer'));
// eslint-disable-next-line import/no-dynamic-require, global-require
const { detectSaturationKnee, detectLatencySpikes } = require(path.join(
  config.jmeter.analysisDir,
  'analyzer'
));

describe('P2 Measurement Integrity, Time-Series Consistency & Historical Telemetry Isolation', () => {
  let tempDir;
  let prevResultsDir;

  before(() => {
    prevResultsDir = process.env.JMETER_RESULTS_DIR;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pedp-p2-telemetry-'));
    process.env.JMETER_RESULTS_DIR = tempDir;

    // 1. Historical completed run WITHOUT run-scoped telemetry
    const runNoInfra = 'load_hist_no_infra_001';
    const dir1 = path.join(tempDir, runNoInfra);
    fs.mkdirSync(dir1, { recursive: true });
    fs.writeFileSync(
      path.join(dir1, 'results.jtl'),
      [
        'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads',
        '1767261600000,30,GET /api/claims,200,OK,vu-1,text,true,,400,50,10,10',
        '1767261602000,35,GET /api/claims,200,OK,vu-1,text,true,,400,50,10,10',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir1, 'run-metadata.json'),
      JSON.stringify({
        runId: runNoInfra,
        scenario: 'load',
        status: 'COMPLETED',
        startedAt: '2026-01-01T10:00:00.000Z',
        endedAt: '2026-01-01T10:01:00.000Z',
        summary: {
          totalRequests: 2,
          errorCount: 0,
          errorRatePct: 0,
          avgResponseTimeMs: 32.5,
          p95ResponseTimeMs: 35,
          p99ResponseTimeMs: 35,
          throughputRps: 1,
          endpoints: {},
        },
      }),
      'utf8'
    );

    // 2. Historical completed run WITH run-scoped telemetry
    const runWithInfra = 'load_hist_with_infra_002';
    const dir2 = path.join(tempDir, runWithInfra);
    fs.mkdirSync(dir2, { recursive: true });
    fs.writeFileSync(
      path.join(dir2, 'results.jtl'),
      [
        'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads',
        '1767261600000,30,GET /api/claims,200,OK,vu-1,text,true,,400,50,10,10',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir2, 'run-metadata.json'),
      JSON.stringify({
        runId: runWithInfra,
        scenario: 'load',
        status: 'COMPLETED',
        startedAt: '2026-01-01T11:00:00.000Z',
        endedAt: '2026-01-01T11:01:00.000Z',
        infraSnapshot: {
          telemetryScope: 'run-scoped',
          capturedDuringRun: true,
          cpuPercent: 91.5,
          memoryUsedPercent: 60,
          dbP95QueryMs: 310,
          dbAvgQueryMs: 140,
          dbPoolWaitingCount: 2,
        },
        summary: {
          totalRequests: 1,
          errorCount: 0,
          errorRatePct: 0,
          avgResponseTimeMs: 30,
          p95ResponseTimeMs: 30,
          p99ResponseTimeMs: 30,
          throughputRps: 1,
          endpoints: {},
        },
      }),
      'utf8'
    );
  });

  after(() => {
    if (prevResultsDir === undefined) delete process.env.JMETER_RESULTS_DIR;
    else process.env.JMETER_RESULTS_DIR = prevResultsDir;
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('parses quoted CSV fields with embedded commas and escaped quotes accurately', () => {
    const line = '1767261600000,42,"GET /api/claims, filter=""active""",200,OK,vu-1,text,true';
    const parsed = parseCsvLine(line);
    assert.equal(parsed.unclosedQuote, false);
    assert.equal(parsed.fields[2], 'GET /api/claims, filter="active"');
  });

  it('distinguishes zero measured requests from corrupt/missing JTL and preserves missing metrics as null', () => {
    // Valid header, 0 samples -> totalRequests === 0, latencies === null (never fabricated 0)
    const zeroJtl = parseJtlContent('timeStamp,elapsed,label,success\n');
    assert.equal(zeroJtl.valid, true);
    assert.equal(zeroJtl.dataQuality.zeroRequests, true);
    assert.equal(zeroJtl.summary.totalRequests, 0);
    assert.equal(zeroJtl.summary.p95ResponseTimeMs, null);
    assert.equal(zeroJtl.summary.throughputRps, null);
    assert.equal(zeroJtl.summary.errorRatePct, null);
    assert.deepEqual(zeroJtl.summary.units, MEASUREMENT_UNITS);

    // Optional byte columns omitted -> receivedKBPerSec / sentKBPerSec remain null
    const minimalCols = parseJtlContent(
      'timeStamp,elapsed,label,success\n1767261600000,25,GET /health,true\n1767261601000,35,GET /health,true\n'
    );
    assert.equal(minimalCols.valid, true);
    assert.equal(minimalCols.summary.totalRequests, 2);
    assert.equal(minimalCols.summary.receivedKBPerSec, null);
    assert.equal(minimalCols.summary.sentKBPerSec, null);
    assert.equal(minimalCols.summary.peakConcurrentUsers, null);

    // Missing required column -> invalid, summary is null
    const missingCols = parseJtlContent('timeStamp,label\n1767261600000,GET /health\n');
    assert.equal(missingCols.valid, false);
    assert.equal(missingCols.summary, null);
    assert.ok(missingCols.dataQuality.missingColumns.includes('elapsed'));
  });

  it('validates JTL ownership against the requested runId', () => {
    const jtlPath = path.join(tempDir, 'load_hist_no_infra_001', 'results.jtl');
    const wrongOwner = parseJtlFile(jtlPath, { expectedRunId: 'some_other_run_999' });
    assert.equal(wrongOwner.valid, false);
    assert.match(wrongOwner.reason, /does not match requested runId/i);

    const rightOwner = parseJtlFile(jtlPath, { expectedRunId: 'load_hist_no_infra_001' });
    assert.equal(rightOwner.valid, true);
  });

  it('produces canonical time-series buckets consumed consistently by analyzer saturation knee and spike detection', () => {
    const rows = [
      'timeStamp,elapsed,label,success,allThreads',
      '1767261600000,20,GET /api/claims,true,10',
      '1767261602000,22,GET /api/claims,true,20',
      '1767261604000,21,GET /api/claims,true,30',
      '1767261606000,23,GET /api/claims,true,40',
      '1767261608000,25,GET /api/claims,true,50',
      '1767261610000,450,GET /api/claims,true,80',
      '1767261612000,24,GET /api/claims,true,80',
      '1767261614000,23,GET /api/claims,true,80',
    ].join('\n');

    const parsed = parseJtlContent(rows, { bucketMs: 2000 });
    assert.equal(parsed.valid, true);
    assert.equal(parsed.timeSeries.length, 8);
    for (const pt of parsed.timeSeries) {
      assert.ok(typeof pt.bucket === 'string' && pt.bucket.length > 0, 'Every bucket must have canonical bucket label');
      assert.equal(pt.bucket, pt.timestamp);
      assert.equal(typeof pt.offsetSec, 'number');
    }

    const knee = detectSaturationKnee(parsed.timeSeries);
    assert.ok(knee, 'Saturation knee should be detected');
    assert.equal(knee.kneeBucket, parsed.timeSeries[5].bucket);
    assert.equal(knee.activeThreadsAtKnee, 80);

    const spikes = detectLatencySpikes(parsed.timeSeries);
    assert.equal(spikes.length, 1);
    assert.equal(spikes[0].bucket, parsed.timeSeries[5].bucket);
  });

  it('isolates historical runs from current live system metrics and uses run-scoped telemetry when present', async () => {
    // Historical run without recorded run-scoped telemetry -> NEVER attaches live CPU/memory/DB
    const noInfraRes = await request(app).get('/api/tests/runs/load_hist_no_infra_001/analysis');
    assert.equal(noInfraRes.status, 200);
    assert.equal(noInfraRes.body.data.telemetryScope, 'unavailable');
    assert.equal(noInfraRes.body.data.infraSnapshot, null);

    // Report JSON also excludes live system metrics for historical runs without run-scoped telemetry
    const noInfraReport = await request(app)
      .get('/api/tests/runs/load_hist_no_infra_001/report')
      .query({ format: 'json' });
    assert.equal(noInfraReport.status, 200);
    assert.equal(noInfraReport.body.sections.infrastructureUtilization.telemetryScope, 'unavailable');
    assert.equal(noInfraReport.body.sections.infrastructureUtilization.cpuPercent, undefined);

    // Historical run WITH run-scoped telemetry -> uses that run's stored 91.5% CPU & 310ms DB P95
    const withInfraRes = await request(app).get('/api/tests/runs/load_hist_with_infra_002/analysis');
    assert.equal(withInfraRes.status, 200);
    assert.equal(withInfraRes.body.data.telemetryScope, 'run-scoped');
    assert.equal(withInfraRes.body.data.infraSnapshot.cpuPercent, 91.5);
    const findingIds = withInfraRes.body.data.findings.map((f) => f.id);
    assert.ok(findingIds.includes('high-cpu-utilization'));
    assert.ok(findingIds.includes('database-bottleneck'));
  });

  it('verifies frontend BottleneckAnalysisSection decouples analysis from live telemetry polling and PerformanceTrendsSection uses interval rates', () => {
    const bottleneckSrc = fs.readFileSync(
      path.resolve(__dirname, '../../../frontend/src/components/BottleneckAnalysisSection.jsx'),
      'utf8'
    );
    assert.ok(
      !bottleneckSrc.includes('metrics?.timestamp'),
      'BottleneckAnalysisSection must not re-run analysis on live metrics.timestamp polling'
    );
    assert.ok(
      bottleneckSrc.includes('analysisCacheRef'),
      'BottleneckAnalysisSection must cache completed run analysis to prevent repeated requests'
    );

    const trendsSrc = fs.readFileSync(
      path.resolve(__dirname, '../../../frontend/src/components/PerformanceTrendsSection.jsx'),
      'utf8'
    );
    assert.ok(
      !trendsSrc.includes('Cumulative Requests') && !trendsSrc.includes('Cumulative Errors'),
      'PerformanceTrendsSection live charts must plot interval rates instead of cumulative totals'
    );
    assert.ok(trendsSrc.includes('pt.throughputRps') && trendsSrc.includes('pt.errorRatePercent'));
  });
});
