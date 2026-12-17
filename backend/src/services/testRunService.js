const fs = require('fs');
const path = require('path');
const config = require('../config/env');
const { NotFoundError, ValidationError } = require('../utils/errors');

const RUN_ID_REGEX = /^[a-zA-Z0-9_-]{3,128}$/;

function assertValidRunId(runId) {
  if (typeof runId !== 'string' || !RUN_ID_REGEX.test(runId)) {
    throw new ValidationError('Invalid test run ID format');
  }
}

function getResultsDir(customDir) {
  return path.resolve(customDir || config.jmeter.resultsDir);
}

function parseCsvLine(line) {
  const fields = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
}

function isTransactionControllerRow(label, url) {
  return (typeof label === 'string' && label.startsWith('TX_')) || url === 'null' || url === '';
}

function parseJtlTimeSeries(jtlPath) {
  if (!fs.existsSync(jtlPath)) {
    return {
      timeSeries: [],
      statusCodes: {},
      peakVirtualUsers: 0,
      httpSampleCount: 0,
    };
  }

  const raw = fs.readFileSync(jtlPath, 'utf8');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length <= 1) {
    return {
      timeSeries: [],
      statusCodes: {},
      peakVirtualUsers: 0,
      httpSampleCount: 0,
    };
  }

  const header = parseCsvLine(lines[0]);
  const colIndex = {};
  header.forEach((name, idx) => {
    colIndex[name.trim()] = idx;
  });

  const tsIdx = colIndex.timeStamp;
  const elapsedIdx = colIndex.elapsed;
  const labelIdx = colIndex.label;
  const codeIdx = colIndex.responseCode;
  const successIdx = colIndex.success;
  const allThreadsIdx = colIndex.allThreads;
  const urlIdx = colIndex.URL;

  const samples = [];
  const statusCodes = {};
  let peakVirtualUsers = 0;
  let minTs = Infinity;
  let maxTs = -Infinity;

  for (let i = 1; i < lines.length; i += 1) {
    const cols = parseCsvLine(lines[i]);
    const ts = Number(cols[tsIdx]);
    const elapsed = Number(cols[elapsedIdx]);
    if (!Number.isFinite(ts) || !Number.isFinite(elapsed)) continue;

    const label = labelIdx !== undefined ? cols[labelIdx] : '';
    const url = urlIdx !== undefined ? cols[urlIdx] : '';
    const allThreads = allThreadsIdx !== undefined ? Number(cols[allThreadsIdx]) || 0 : 0;

    if (allThreads > peakVirtualUsers) {
      peakVirtualUsers = allThreads;
    }

    // Skip Transaction Controller synthetic wrapper rows to avoid double-counting HTTP requests
    if (isTransactionControllerRow(label, url)) {
      continue;
    }

    const code = codeIdx !== undefined && cols[codeIdx] ? String(cols[codeIdx]).trim() : 'unknown';
    statusCodes[code] = (statusCodes[code] || 0) + 1;

    const success = successIdx !== undefined ? String(cols[successIdx]).toLowerCase() === 'true' : true;

    if (ts < minTs) minTs = ts;
    if (ts > maxTs) maxTs = ts;

    samples.push({ ts, elapsed, success, allThreads });
  }

  if (samples.length === 0) {
    return {
      timeSeries: [],
      statusCodes,
      peakVirtualUsers,
      httpSampleCount: 0,
    };
  }

  const spanSec = Math.max(1, (maxTs - minTs) / 1000);
  let bucketSizeSec = 1;
  if (spanSec > 600) {
    bucketSizeSec = 15;
  } else if (spanSec > 180) {
    bucketSizeSec = 5;
  } else if (spanSec > 60) {
    bucketSizeSec = 2;
  }

  const bucketMs = bucketSizeSec * 1000;
  const buckets = new Map();

  for (const sample of samples) {
    const bucketKey = Math.floor((sample.ts - minTs) / bucketMs);
    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        offsetSec: bucketKey * bucketSizeSec,
        timestamp: new Date(minTs + bucketKey * bucketMs).toISOString(),
        durations: [],
        errors: 0,
        maxThreads: 0,
      };
      buckets.set(bucketKey, bucket);
    }
    bucket.durations.push(sample.elapsed);
    if (!sample.success) bucket.errors += 1;
    if (sample.allThreads > bucket.maxThreads) bucket.maxThreads = sample.allThreads;
  }

  const timeSeries = [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, bucket]) => {
      const count = bucket.durations.length;
      const sum = bucket.durations.reduce((acc, v) => acc + v, 0);
      return {
        offsetSec: bucket.offsetSec,
        timestamp: bucket.timestamp,
        requests: count,
        throughputRps: Number((count / bucketSizeSec).toFixed(2)),
        avgMs: Number((sum / count).toFixed(2)),
        p95Ms: percentile(bucket.durations, 95),
        maxMs: Math.max(...bucket.durations),
        errorCount: bucket.errors,
        errorRatePct: Number(((bucket.errors / count) * 100).toFixed(2)),
        activeUsers: bucket.maxThreads,
      };
    });

  return {
    timeSeries,
    statusCodes,
    peakVirtualUsers,
    httpSampleCount: samples.length,
    bucketSizeSec,
  };
}

function splitEndpoints(endpointsMap = {}) {
  const httpEndpoints = [];
  const transactions = [];

  for (const [name, stats] of Object.entries(endpointsMap)) {
    const entry = { name, ...stats };
    if (name.startsWith('TX_')) {
      transactions.push(entry);
    } else {
      httpEndpoints.push(entry);
    }
  }

  httpEndpoints.sort((a, b) => (b.p95Ms || 0) - (a.p95Ms || 0));
  transactions.sort((a, b) => (b.p95Ms || 0) - (a.p95Ms || 0));

  return { httpEndpoints, transactions };
}

function readRunMetadata(runDir) {
  const metaPath = path.join(runDir, 'run-metadata.json');
  if (!fs.existsSync(metaPath)) return null;

  try {
    const raw = fs.readFileSync(metaPath, 'utf8');
    const metadata = JSON.parse(raw);
    const hasHtmlReport = fs.existsSync(path.join(runDir, 'html-report', 'index.html'));
    const hasJtl = fs.existsSync(path.join(runDir, 'results.jtl'));
    return {
      ...metadata,
      dataSource: metadata.dataSource || 'measured-jmeter-jtl',
      artifactsAvailable: {
        htmlReport: hasHtmlReport,
        jtl: hasJtl,
        htmlReportUrl: hasHtmlReport
          ? `/api/test-runs/${encodeURIComponent(metadata.runId)}/html-report/index.html`
          : null,
      },
    };
  } catch (_) {
    return null;
  }
}

function listTestRuns(options = {}) {
  const resultsDir = getResultsDir(options.resultsDir);
  if (!fs.existsSync(resultsDir)) {
    return [];
  }

  const entries = fs.readdirSync(resultsDir, { withFileTypes: true });
  const runs = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || !RUN_ID_REGEX.test(entry.name)) continue;
    const runDir = path.join(resultsDir, entry.name);
    const meta = readRunMetadata(runDir);
    if (!meta) continue;

    if (options.scenario && meta.scenario !== options.scenario) continue;
    runs.push(meta);
  }

  runs.sort((a, b) => {
    const ta = new Date(a.startedAt || 0).getTime();
    const tb = new Date(b.startedAt || 0).getTime();
    return tb - ta;
  });

  return runs;
}

function getTestRunById(runId, options = {}) {
  assertValidRunId(runId);
  const resultsDir = getResultsDir(options.resultsDir);
  const runDir = path.resolve(resultsDir, runId);

  if (!runDir.startsWith(resultsDir + path.sep)) {
    throw new ValidationError('Invalid test run path');
  }

  const meta = readRunMetadata(runDir);
  if (!meta) {
    throw new NotFoundError(`Test run '${runId}' not found`);
  }

  const jtlData = parseJtlTimeSeries(path.join(runDir, 'results.jtl'));
  const { httpEndpoints, transactions } = splitEndpoints(meta.summary?.endpoints || {});

  return {
    ...meta,
    peakVirtualUsers: jtlData.peakVirtualUsers,
    httpSampleCount: jtlData.httpSampleCount,
    statusCodes: jtlData.statusCodes,
    bucketSizeSec: jtlData.bucketSizeSec || 1,
    timeSeries: jtlData.timeSeries,
    httpEndpoints,
    transactions,
  };
}

function computeDelta(baselineVal, candidateVal, lowerIsBetter = true) {
  const base = Number(baselineVal || 0);
  const cand = Number(candidateVal || 0);
  const diff = Number((cand - base).toFixed(2));
  const pctChange =
    base !== 0 ? Number((((cand - base) / Math.abs(base)) * 100).toFixed(2)) : cand === 0 ? 0 : 100;

  let direction = 'unchanged';
  if (Math.abs(diff) > 0.01) {
    if (lowerIsBetter) {
      direction = diff < 0 ? 'improved' : 'regressed';
    } else {
      direction = diff > 0 ? 'improved' : 'regressed';
    }
  }

  return { baseline: base, candidate: cand, diff, pctChange, direction };
}

function compareTestRuns(baselineId, candidateId, options = {}) {
  if (!baselineId || !candidateId) {
    throw new ValidationError('Both baseline and candidate run IDs are required');
  }
  const baseline = getTestRunById(baselineId, options);
  const candidate = getTestRunById(candidateId, options);

  const bSum = baseline.summary || {};
  const cSum = candidate.summary || {};

  const kpiComparison = {
    avgResponseTimeMs: computeDelta(bSum.avgResponseTimeMs, cSum.avgResponseTimeMs, true),
    p90ResponseTimeMs: computeDelta(bSum.p90ResponseTimeMs, cSum.p90ResponseTimeMs, true),
    p95ResponseTimeMs: computeDelta(bSum.p95ResponseTimeMs, cSum.p95ResponseTimeMs, true),
    p99ResponseTimeMs: computeDelta(bSum.p99ResponseTimeMs, cSum.p99ResponseTimeMs, true),
    throughputRps: computeDelta(bSum.throughputRps, cSum.throughputRps, false),
    errorRatePct: computeDelta(bSum.errorRatePct, cSum.errorRatePct, true),
    totalRequests: computeDelta(bSum.totalRequests, cSum.totalRequests, false),
  };

  const bEndpoints = bSum.endpoints || {};
  const cEndpoints = cSum.endpoints || {};
  const allEndpointNames = new Set([...Object.keys(bEndpoints), ...Object.keys(cEndpoints)]);

  const endpointComparison = [];
  for (const name of allEndpointNames) {
    if (name.startsWith('TX_')) continue;
    const be = bEndpoints[name] || null;
    const ce = cEndpoints[name] || null;
    endpointComparison.push({
      endpoint: name,
      inBothRuns: Boolean(be && ce),
      avgMs: computeDelta(be?.avgMs ?? 0, ce?.avgMs ?? 0, true),
      p95Ms: computeDelta(be?.p95Ms ?? 0, ce?.p95Ms ?? 0, true),
      throughputRps: computeDelta(be?.throughputRps ?? 0, ce?.throughputRps ?? 0, false),
      errorPct: computeDelta(be?.errorPct ?? 0, ce?.errorPct ?? 0, true),
    });
  }

  endpointComparison.sort((a, b) => Math.abs(b.p95Ms.diff) - Math.abs(a.p95Ms.diff));

  // Derive measured verdict strictly from P95, Throughput, and Error Rate
  let verdict = 'neutral';
  const signals = [
    kpiComparison.p95ResponseTimeMs.direction,
    kpiComparison.throughputRps.direction,
    kpiComparison.errorRatePct.direction,
  ];
  const improvedCount = signals.filter((s) => s === 'improved').length;
  const regressedCount = signals.filter((s) => s === 'regressed').length;
  if (improvedCount > 0 && regressedCount === 0) verdict = 'improved';
  else if (regressedCount > 0 && improvedCount === 0) verdict = 'regressed';
  else if (improvedCount > 0 && regressedCount > 0) verdict = 'mixed';

  return {
    dataSource: 'measured-jmeter-jtl',
    comparedAt: new Date().toISOString(),
    verdict,
    baseline: {
      runId: baseline.runId,
      scenario: baseline.scenario,
      startedAt: baseline.startedAt,
      elapsedSeconds: baseline.elapsedSeconds,
      peakVirtualUsers: baseline.peakVirtualUsers,
      summary: bSum,
    },
    candidate: {
      runId: candidate.runId,
      scenario: candidate.scenario,
      startedAt: candidate.startedAt,
      elapsedSeconds: candidate.elapsedSeconds,
      peakVirtualUsers: candidate.peakVirtualUsers,
      summary: cSum,
    },
    kpiComparison,
    endpointComparison,
  };
}

function buildRunCsvExport(run) {
  const rows = [
    [
      'runId',
      'scenario',
      'startedAt',
      'endpoint',
      'type',
      'samples',
      'errors',
      'errorPct',
      'avgMs',
      'minMs',
      'maxMs',
      'p90Ms',
      'p95Ms',
      'p99Ms',
      'throughputRps',
    ].join(','),
  ];

  const endpoints = run.summary?.endpoints || {};
  for (const [name, stats] of Object.entries(endpoints)) {
    const safeName = `"${String(name).replace(/"/g, '""')}"`;
    const type = name.startsWith('TX_') ? 'transaction' : 'http';
    rows.push(
      [
        run.runId,
        run.scenario,
        run.startedAt,
        safeName,
        type,
        stats.samples ?? 0,
        stats.errors ?? 0,
        stats.errorPct ?? 0,
        stats.avgMs ?? 0,
        stats.minMs ?? 0,
        stats.maxMs ?? 0,
        stats.p90Ms ?? 0,
        stats.p95Ms ?? 0,
        stats.p99Ms ?? 0,
        stats.throughputRps ?? 0,
      ].join(',')
    );
  }

  return rows.join('\n');
}

function resolveReportFilePath(runId, relativePath = 'index.html', options = {}) {
  assertValidRunId(runId);
  const resultsDir = getResultsDir(options.resultsDir);
  const reportRoot = path.resolve(resultsDir, runId, 'html-report');

  if (!reportRoot.startsWith(resultsDir + path.sep) || !fs.existsSync(reportRoot)) {
    throw new NotFoundError(`HTML report for test run '${runId}' not found`);
  }

  const normalizedRel = relativePath && relativePath !== '/' ? relativePath : 'index.html';
  const targetPath = path.resolve(reportRoot, normalizedRel.replace(/^\/+/, ''));

  if (targetPath !== reportRoot && !targetPath.startsWith(reportRoot + path.sep)) {
    throw new ValidationError('Invalid report asset path');
  }

  if (!fs.existsSync(targetPath) || fs.statSync(targetPath).isDirectory()) {
    throw new NotFoundError('Requested report file not found');
  }

  return targetPath;
}

module.exports = {
  listTestRuns,
  getTestRunById,
  compareTestRuns,
  buildRunCsvExport,
  resolveReportFilePath,
  parseJtlTimeSeries,
  parseCsvLine,
  computeDelta,
};
