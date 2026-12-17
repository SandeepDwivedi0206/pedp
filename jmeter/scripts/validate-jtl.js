#!/usr/bin/env node
/**
 * PEDP JMeter Result Summarizer & Validator
 *
 * Reads JMeter's generated html-report/statistics.json (and results.jtl),
 * writes a structured run-metadata.json alongside the test artifacts, and
 * prints a concise executive summary table of measured results.
 *
 * Never fabricates metrics; only reports values directly measured in the run.
 */

const fs = require('fs');
const path = require('path');

function loadJtlNormalizer() {
  const candidates = [
    path.resolve(__dirname, '../../analysis/jtlNormalizer.js'),
    path.resolve('/jmeter/analysis/jtlNormalizer.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      // eslint-disable-next-line import/no-dynamic-require, global-require
      return require(candidate);
    }
  }
  return null;
}

const jtlNormalizer = loadJtlNormalizer();

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      args[key] = val;
    }
  }
  return args;
}

function round(val, digits = 2) {
  const num = Number(val);
  if (!Number.isFinite(num)) return 0;
  return Number(num.toFixed(digits));
}

function extractSummaryFromStatistics(stats) {
  const total = stats.Total || stats.TOTAL;
  if (!total) return null;

  const endpoints = {};
  for (const [label, row] of Object.entries(stats)) {
    if (label === 'Total' || label === 'TOTAL') continue;
    endpoints[label] = {
      samples: row.sampleCount,
      errors: row.errorCount,
      errorPct: round(row.errorPct),
      avgMs: round(row.meanResTime),
      minMs: round(row.minResTime),
      maxMs: round(row.maxResTime),
      p90Ms: round(row.pct1ResTime),
      p95Ms: round(row.pct2ResTime),
      p99Ms: round(row.pct3ResTime),
      throughputRps: round(row.throughput),
    };
  }

  return {
    totalRequests: total.sampleCount,
    errorCount: total.errorCount,
    errorRatePct: round(total.errorPct),
    avgResponseTimeMs: round(total.meanResTime),
    minResponseTimeMs: round(total.minResTime),
    maxResponseTimeMs: round(total.maxResTime),
    p90ResponseTimeMs: round(total.pct1ResTime),
    p95ResponseTimeMs: round(total.pct2ResTime),
    p99ResponseTimeMs: round(total.pct3ResTime),
    throughputRps: round(total.throughput),
    receivedKBPerSec: round(total.receivedKBytesPerSec),
    sentKBPerSec: round(total.sentKBytesPerSec),
    endpoints,
  };
}

function formatTableRow(cols, widths) {
  return cols.map((c, idx) => String(c).padEnd(widths[idx])).join(' | ');
}

function printSummaryTable(summary) {
  if (!summary) {
    console.log('[pedp-summary] No statistics.json found to summarize.');
    return;
  }

  console.log('\n--- Measured JMeter Execution Summary ---');
  console.log(
    `Total Requests : ${summary.totalRequests} | Errors: ${summary.errorCount} (${summary.errorRatePct}%) | Throughput: ${summary.throughputRps} req/s`
  );
  console.log(
    `Response Times : Avg=${summary.avgResponseTimeMs}ms | P90=${summary.p90ResponseTimeMs}ms | P95=${summary.p95ResponseTimeMs}ms | P99=${summary.p99ResponseTimeMs}ms | Max=${summary.maxResponseTimeMs}ms`
  );

  const widths = [38, 7, 7, 7, 8, 8, 8, 8];
  const header = ['Endpoint / Transaction', 'Count', 'Err%', 'Avg(ms)', 'P90(ms)', 'P95(ms)', 'P99(ms)', 'RPS'];
  console.log('');
  console.log(formatTableRow(header, widths));
  console.log(widths.map((w) => '-'.repeat(w)).join('-+-'));

  const entries = Object.entries(summary.endpoints).sort((a, b) => b[1].p95Ms - a[1].p95Ms);
  for (const [label, ep] of entries) {
    const shortLabel = label.length > 38 ? `${label.slice(0, 35)}...` : label;
    console.log(
      formatTableRow(
        [shortLabel, ep.samples, ep.errorPct, ep.avgMs, ep.p90Ms, ep.p95Ms, ep.p99Ms, ep.throughputRps],
        widths
      )
    );
  }
  console.log('');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const runDir = args['run-dir'] || '.';
  const runId = args['run-id'] || path.basename(runDir);
  const statsPath = path.join(runDir, 'html-report', 'statistics.json');
  const jtlPath = path.join(runDir, 'results.jtl');
  const exitCode = Number(args['exit-code'] || 0);

  let jtlParsed = null;
  if (jtlNormalizer && fs.existsSync(jtlPath)) {
    jtlParsed = jtlNormalizer.parseJtlFile(jtlPath, { expectedRunId: runId });
  }

  let summary = null;
  if (jtlParsed && jtlParsed.valid && jtlParsed.summary) {
    summary = jtlParsed.summary;
  } else if (fs.existsSync(statsPath)) {
    const raw = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
    summary = extractSummaryFromStatistics(raw);
  }

  const jtlValid = jtlParsed ? jtlParsed.valid : fs.existsSync(jtlPath);
  const status = exitCode === 0 && jtlValid && summary !== null ? 'COMPLETED' : 'FAILED';

  const metadata = {
    runId,
    scenario: args.scenario || 'unknown',
    testType: args['test-type'] || 'load',
    planFile: args['plan-file'] || '',
    target: args.target || '',
    datadogMode: args['datadog-mode'] || 'local-fallback',
    executor: 'apache-jmeter-5.6.3',
    startedAt: args['started-at'] || null,
    endedAt: args['ended-at'] || null,
    elapsedSeconds: Number(args['elapsed-sec'] || 0),
    exitCode,
    status,
    dataSource: 'measured-jmeter-jtl',
    dataQuality: jtlParsed?.dataQuality || null,
    units: jtlNormalizer?.MEASUREMENT_UNITS || {
      latency: 'ms',
      throughput: 'req/s',
      errorRate: '%',
      dataRate: 'KB/s',
    },
    artifacts: {
      jtl: fs.existsSync(jtlPath) ? 'results.jtl' : null,
      htmlReport: fs.existsSync(path.join(runDir, 'html-report', 'index.html'))
        ? 'html-report/index.html'
        : null,
      statisticsJson: fs.existsSync(statsPath) ? 'html-report/statistics.json' : null,
      log: fs.existsSync(path.join(runDir, 'jmeter.log')) ? 'jmeter.log' : null,
    },
    summary,
  };

  if (args['metadata-out']) {
    fs.writeFileSync(args['metadata-out'], JSON.stringify(metadata, null, 2), 'utf8');
  }

  printSummaryTable(summary);

  // Optional threshold check when explicitly requested
  if (summary && args['max-error-pct'] !== undefined) {
    const limit = Number(args['max-error-pct']);
    if (summary.errorRatePct > limit) {
      console.error(
        `[pedp-summary] FAIL: Error rate ${summary.errorRatePct}% exceeded limit ${limit}%`
      );
      process.exit(1);
    }
  }
  if (summary && args['max-p95-ms'] !== undefined) {
    const limit = Number(args['max-p95-ms']);
    if (summary.p95ResponseTimeMs > limit) {
      console.error(
        `[pedp-summary] FAIL: P95 latency ${summary.p95ResponseTimeMs}ms exceeded limit ${limit}ms`
      );
      process.exit(1);
    }
  }
}

if (require.main === module) {
  main();
}

module.exports = { extractSummaryFromStatistics };
