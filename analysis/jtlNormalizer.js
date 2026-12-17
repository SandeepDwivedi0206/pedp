/**
 * PEDP Authoritative JTL Parser & Metric Normalizer
 *
 * Shared by:
 *   - Backend Execution Manager (backend/src/services/testExecutionService.js)
 *   - JMeter CLI Validator (jmeter/scripts/validate-jtl.js)
 *   - Executive Report Generator (analysis/reportGenerator.js)
 *
 * Measurement Integrity Contract:
 *   - RFC-4180 CSV parsing (handles quoted fields containing commas and escaped quotes).
 *   - Validates required JTL columns (timeStamp, elapsed, label, success).
 *   - Never fabricates metrics: unavailable metrics remain `null`, never coerced to `0`.
 *   - Distinguishes zero measured requests (`totalRequests: 0`, latencies `null`) from
 *     missing/corrupt JTL (`valid: false`, `summary: null`).
 *   - Preserves explicit measurement units.
 *   - Produces one canonical time-series bucket contract (`bucket`, `timestamp`, `offsetSec`, ...).
 */

const fs = require('fs');
const path = require('path');

const REQUIRED_JTL_COLUMNS = ['timeStamp', 'elapsed', 'label', 'success'];

const MEASUREMENT_UNITS = Object.freeze({
  latency: 'ms',
  throughput: 'req/s',
  errorRate: '%',
  dataRate: 'KB/s',
  duration: 's',
});

function roundOrNull(val, digits = 2) {
  if (val === null || val === undefined) return null;
  const num = Number(val);
  return Number.isFinite(num) ? Number(num.toFixed(digits)) : null;
}

function percentileOrNull(values, p) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return roundOrNull(sorted[idx]);
}

/**
 * RFC-4180 compliant single-line CSV parser.
 * Handles quoted fields with embedded commas and doubled double-quotes ("").
 * Returns `{ fields, unclosedQuote }`.
 */
function parseCsvLine(line) {
  const fields = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      if (current.length === 0) {
        inQuotes = true;
      } else {
        current += ch;
      }
    } else if (ch === ',') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }

  fields.push(current);
  return { fields, unclosedQuote: inQuotes };
}

function parseBooleanStrict(val) {
  const normalized = String(val ?? '').trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  return null;
}

function parseFiniteNumber(val) {
  if (val === undefined || val === null) return null;
  const trimmed = String(val).trim();
  if (trimmed === '') return null;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

/**
 * Validates that a JTL file path belongs to the requested run directory (if expectedRunId supplied)
 * and checks run-metadata.json ownership when present.
 */
function validateJtlOwnership(jtlPath, expectedRunId = null) {
  if (!jtlPath || typeof jtlPath !== 'string') {
    return { ok: false, reason: 'JTL path is required' };
  }
  const resolved = path.resolve(jtlPath);
  if (!expectedRunId) {
    return { ok: true, resolvedPath: resolved };
  }

  const parentDir = path.dirname(resolved);
  const parentName = path.basename(parentDir);
  if (parentName !== expectedRunId) {
    return {
      ok: false,
      reason: `JTL directory '${parentName}' does not match requested runId '${expectedRunId}'`,
    };
  }

  const metaPath = path.join(parentDir, 'run-metadata.json');
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (meta && meta.runId && meta.runId !== expectedRunId) {
        return {
          ok: false,
          reason: `run-metadata.json runId '${meta.runId}' does not match requested runId '${expectedRunId}'`,
        };
      }
    } catch (_) {
      // Unreadable metadata is reported elsewhere; ownership check continues on directory match
    }
  }

  return { ok: true, resolvedPath: resolved };
}

/**
 * Parses and normalizes a JMeter JTL CSV string into authoritative summary metrics,
 * endpoint metrics, canonical time-series buckets, and data-quality diagnostics.
 */
function parseJtlContent(rawContent, options = {}) {
  const bucketMs = Number.isFinite(Number(options.bucketMs)) && Number(options.bucketMs) > 0
    ? Number(options.bucketMs)
    : 2000;
  const includeTransactionRollups = Boolean(options.includeTransactionRollups);

  if (typeof rawContent !== 'string' || rawContent.trim().length === 0) {
    return {
      valid: false,
      reason: 'JTL content is empty',
      summary: null,
      timeSeries: [],
      dataQuality: {
        totalDataRows: 0,
        validSamples: 0,
        skippedTransactionRows: 0,
        malformedRows: 0,
        partial: false,
        zeroRequests: false,
        missingColumns: [...REQUIRED_JTL_COLUMNS],
      },
      units: MEASUREMENT_UNITS,
    };
  }

  const rawLines = rawContent.split(/\r?\n/);
  // Trim trailing blank lines only
  while (rawLines.length > 0 && rawLines[rawLines.length - 1].trim() === '') {
    rawLines.pop();
  }

  if (rawLines.length === 0) {
    return {
      valid: false,
      reason: 'JTL contains no header row',
      summary: null,
      timeSeries: [],
      dataQuality: {
        totalDataRows: 0,
        validSamples: 0,
        skippedTransactionRows: 0,
        malformedRows: 0,
        partial: false,
        zeroRequests: false,
        missingColumns: [...REQUIRED_JTL_COLUMNS],
      },
      units: MEASUREMENT_UNITS,
    };
  }

  const headerParsed = parseCsvLine(rawLines[0].replace(/^\uFEFF/, ''));
  if (headerParsed.unclosedQuote) {
    return {
      valid: false,
      reason: 'JTL header row is malformed (unclosed quote)',
      summary: null,
      timeSeries: [],
      dataQuality: {
        totalDataRows: Math.max(0, rawLines.length - 1),
        validSamples: 0,
        skippedTransactionRows: 0,
        malformedRows: 1,
        partial: true,
        zeroRequests: false,
        missingColumns: [...REQUIRED_JTL_COLUMNS],
      },
      units: MEASUREMENT_UNITS,
    };
  }

  const header = headerParsed.fields.map((h) => h.trim());
  const colIndex = new Map(header.map((name, idx) => [name, idx]));
  const missingColumns = REQUIRED_JTL_COLUMNS.filter((col) => !colIndex.has(col));

  if (missingColumns.length > 0) {
    return {
      valid: false,
      reason: `JTL missing required column(s): ${missingColumns.join(', ')}`,
      summary: null,
      timeSeries: [],
      dataQuality: {
        totalDataRows: Math.max(0, rawLines.length - 1),
        validSamples: 0,
        skippedTransactionRows: 0,
        malformedRows: 0,
        partial: false,
        zeroRequests: false,
        missingColumns,
      },
      units: MEASUREMENT_UNITS,
    };
  }

  const idxTs = colIndex.get('timeStamp');
  const idxElapsed = colIndex.get('elapsed');
  const idxLabel = colIndex.get('label');
  const idxSuccess = colIndex.get('success');
  const idxBytes = colIndex.has('bytes') ? colIndex.get('bytes') : -1;
  const idxSentBytes = colIndex.has('sentBytes') ? colIndex.get('sentBytes') : -1;
  const idxAllThreads = colIndex.has('allThreads') ? colIndex.get('allThreads') : -1;

  const minRequiredIdx = Math.max(idxTs, idxElapsed, idxLabel, idxSuccess);

  let totalDataRows = 0;
  let validSamples = 0;
  let skippedTransactionRows = 0;
  let malformedRows = 0;
  let truncatedTailRow = false;

  const allDurations = [];
  let totalErrors = 0;
  let minTs = Infinity;
  let maxEndTs = -Infinity;
  let totalBytes = 0;
  let hasBytesSamples = false;
  let totalSentBytes = 0;
  let hasSentBytesSamples = false;
  let peakThreads = null;

  const endpointsMap = new Map();
  const buckets = new Map();

  for (let i = 1; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (line.trim() === '') continue;
    totalDataRows += 1;

    const parsed = parseCsvLine(line);
    if (parsed.unclosedQuote || parsed.fields.length <= minRequiredIdx) {
      malformedRows += 1;
      if (i === rawLines.length - 1) truncatedTailRow = true;
      continue;
    }

    const label = parsed.fields[idxLabel];
    if (!includeTransactionRollups && label.startsWith('TX_')) {
      skippedTransactionRows += 1;
      continue;
    }

    const ts = parseFiniteNumber(parsed.fields[idxTs]);
    const elapsed = parseFiniteNumber(parsed.fields[idxElapsed]);
    const success = parseBooleanStrict(parsed.fields[idxSuccess]);

    if (ts === null || ts <= 0 || elapsed === null || elapsed < 0 || success === null) {
      malformedRows += 1;
      if (i === rawLines.length - 1) truncatedTailRow = true;
      continue;
    }

    const bytes = idxBytes >= 0 ? parseFiniteNumber(parsed.fields[idxBytes]) : null;
    const sentBytes = idxSentBytes >= 0 ? parseFiniteNumber(parsed.fields[idxSentBytes]) : null;
    const threads = idxAllThreads >= 0 ? parseFiniteNumber(parsed.fields[idxAllThreads]) : null;

    validSamples += 1;
    allDurations.push(elapsed);
    if (!success) totalErrors += 1;

    if (ts < minTs) minTs = ts;
    const endTs = ts + elapsed;
    if (endTs > maxEndTs) maxEndTs = endTs;

    if (bytes !== null && bytes >= 0) {
      totalBytes += bytes;
      hasBytesSamples = true;
    }
    if (sentBytes !== null && sentBytes >= 0) {
      totalSentBytes += sentBytes;
      hasSentBytesSamples = true;
    }
    if (threads !== null && threads >= 0) {
      peakThreads = peakThreads === null ? threads : Math.max(peakThreads, threads);
    }

    let ep = endpointsMap.get(label);
    if (!ep) {
      ep = { durations: [], errors: 0, minTs: ts, maxEndTs: endTs };
      endpointsMap.set(label, ep);
    }
    ep.durations.push(elapsed);
    if (!success) ep.errors += 1;
    if (ts < ep.minTs) ep.minTs = ts;
    if (endTs > ep.maxEndTs) ep.maxEndTs = endTs;

    const bucketKey = Math.floor(ts / bucketMs) * bucketMs;
    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = { ts: bucketKey, durations: [], count: 0, errors: 0, maxThreads: null };
      buckets.set(bucketKey, bucket);
    }
    bucket.count += 1;
    if (!success) bucket.errors += 1;
    bucket.durations.push(elapsed);
    if (threads !== null && threads >= 0) {
      bucket.maxThreads = bucket.maxThreads === null ? threads : Math.max(bucket.maxThreads, threads);
    }
  }

  // If there were data rows and every single non-TX row was malformed -> invalid JTL
  if (validSamples === 0 && malformedRows > 0) {
    return {
      valid: false,
      reason: `JTL contains ${malformedRows} malformed row(s) and 0 valid samples`,
      summary: null,
      timeSeries: [],
      dataQuality: {
        totalDataRows,
        validSamples: 0,
        skippedTransactionRows,
        malformedRows,
        partial: truncatedTailRow || malformedRows > 0,
        zeroRequests: false,
        missingColumns: [],
      },
      units: MEASUREMENT_UNITS,
    };
  }

  // Valid JTL header with zero measured HTTP requests (explicitly distinguished from missing JTL)
  if (validSamples === 0) {
    return {
      valid: true,
      reason: null,
      summary: {
        totalRequests: 0,
        errorCount: 0,
        errorRatePct: null,
        avgResponseTimeMs: null,
        minResponseTimeMs: null,
        maxResponseTimeMs: null,
        p90ResponseTimeMs: null,
        p95ResponseTimeMs: null,
        p99ResponseTimeMs: null,
        throughputRps: null,
        receivedKBPerSec: null,
        sentKBPerSec: null,
        peakConcurrentUsers: null,
        durationSeconds: null,
        units: MEASUREMENT_UNITS,
        endpoints: {},
      },
      timeSeries: [],
      dataQuality: {
        totalDataRows,
        validSamples: 0,
        skippedTransactionRows,
        malformedRows: 0,
        partial: false,
        zeroRequests: true,
        missingColumns: [],
      },
      units: MEASUREMENT_UNITS,
    };
  }

  const windowSec = Math.max((maxEndTs - minTs) / 1000, 0.001);
  const sumDurations = allDurations.reduce((acc, v) => acc + v, 0);

  const endpoints = {};
  for (const [label, ep] of endpointsMap.entries()) {
    const count = ep.durations.length;
    const epSum = ep.durations.reduce((acc, v) => acc + v, 0);
    const epWindowSec = Math.max((ep.maxEndTs - ep.minTs) / 1000, windowSec, 0.001);
    endpoints[label] = {
      samples: count,
      errors: ep.errors,
      errorPct: roundOrNull((ep.errors / count) * 100),
      avgMs: roundOrNull(epSum / count),
      minMs: roundOrNull(Math.min(...ep.durations)),
      maxMs: roundOrNull(Math.max(...ep.durations)),
      p90Ms: percentileOrNull(ep.durations, 90),
      p95Ms: percentileOrNull(ep.durations, 95),
      p99Ms: percentileOrNull(ep.durations, 99),
      throughputRps: roundOrNull(count / epWindowSec),
    };
  }

  const bucketDurationSec = bucketMs / 1000;
  const timeSeries = Array.from(buckets.values())
    .sort((a, b) => a.ts - b.ts)
    .map((b) => {
      const iso = new Date(b.ts).toISOString();
      const avgMs = b.count > 0 ? b.durations.reduce((s, v) => s + v, 0) / b.count : null;
      return {
        bucket: iso,
        timestamp: iso,
        bucketMs,
        offsetSec: roundOrNull((b.ts - minTs) / 1000, 1),
        requests: b.count,
        errors: b.errors,
        throughputRps: roundOrNull(b.count / bucketDurationSec),
        avgResponseTimeMs: roundOrNull(avgMs),
        p95ResponseTimeMs: percentileOrNull(b.durations, 95),
        errorRatePct: b.count > 0 ? roundOrNull((b.errors / b.count) * 100) : null,
        activeThreads: b.maxThreads,
      };
    });

  return {
    valid: true,
    reason: null,
    summary: {
      totalRequests: validSamples,
      errorCount: totalErrors,
      errorRatePct: roundOrNull((totalErrors / validSamples) * 100),
      avgResponseTimeMs: roundOrNull(sumDurations / validSamples),
      minResponseTimeMs: roundOrNull(Math.min(...allDurations)),
      maxResponseTimeMs: roundOrNull(Math.max(...allDurations)),
      p90ResponseTimeMs: percentileOrNull(allDurations, 90),
      p95ResponseTimeMs: percentileOrNull(allDurations, 95),
      p99ResponseTimeMs: percentileOrNull(allDurations, 99),
      throughputRps: roundOrNull(validSamples / windowSec),
      receivedKBPerSec: hasBytesSamples ? roundOrNull(totalBytes / 1024 / windowSec) : null,
      sentKBPerSec: hasSentBytesSamples ? roundOrNull(totalSentBytes / 1024 / windowSec) : null,
      peakConcurrentUsers: peakThreads,
      durationSeconds: roundOrNull(windowSec, 2),
      units: MEASUREMENT_UNITS,
      endpoints,
    },
    timeSeries,
    dataQuality: {
      totalDataRows,
      validSamples,
      skippedTransactionRows,
      malformedRows,
      partial: truncatedTailRow || malformedRows > 0,
      zeroRequests: false,
      missingColumns: [],
    },
    units: MEASUREMENT_UNITS,
  };
}

/**
 * Reads and normalizes a JTL file from disk, optionally validating run ownership.
 */
function parseJtlFile(jtlPath, options = {}) {
  const ownership = validateJtlOwnership(jtlPath, options.expectedRunId || null);
  if (!ownership.ok) {
    return {
      valid: false,
      reason: ownership.reason,
      summary: null,
      timeSeries: [],
      dataQuality: {
        totalDataRows: 0,
        validSamples: 0,
        skippedTransactionRows: 0,
        malformedRows: 0,
        partial: false,
        zeroRequests: false,
        missingColumns: [...REQUIRED_JTL_COLUMNS],
      },
      units: MEASUREMENT_UNITS,
    };
  }

  if (!fs.existsSync(ownership.resolvedPath)) {
    return {
      valid: false,
      reason: `JTL file not found: ${ownership.resolvedPath}`,
      summary: null,
      timeSeries: [],
      dataQuality: {
        totalDataRows: 0,
        validSamples: 0,
        skippedTransactionRows: 0,
        malformedRows: 0,
        partial: false,
        zeroRequests: false,
        missingColumns: [...REQUIRED_JTL_COLUMNS],
      },
      units: MEASUREMENT_UNITS,
    };
  }

  let stat;
  try {
    stat = fs.statSync(ownership.resolvedPath);
  } catch (err) {
    return {
      valid: false,
      reason: `Unable to inspect JTL file: ${err.message}`,
      summary: null,
      timeSeries: [],
      dataQuality: null,
      units: MEASUREMENT_UNITS,
    };
  }

  if (!stat.isFile()) {
    return {
      valid: false,
      reason: 'JTL path is not a regular file',
      summary: null,
      timeSeries: [],
      dataQuality: null,
      units: MEASUREMENT_UNITS,
    };
  }

  const raw = fs.readFileSync(ownership.resolvedPath, 'utf8');
  return parseJtlContent(raw, options);
}

/**
 * Normalizes a summary object from either JTL parsing or JMeter statistics.json
 * without fabricating missing values (preserves null where unmeasured).
 */
function normalizeSummary(rawSummary) {
  if (!rawSummary || typeof rawSummary !== 'object') return null;

  const numOrNull = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
  };
  const intOrNull = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n) : null;
  };

  // Support both object-map endpoints ({ label: { ... } }) and legacy array endpoints
  const endpoints = {};
  if (Array.isArray(rawSummary.endpoints)) {
    for (const ep of rawSummary.endpoints) {
      if (!ep || !ep.label) continue;
      endpoints[ep.label] = {
        samples: intOrNull(ep.samples ?? ep.requests),
        errors: intOrNull(ep.errors ?? ep.errorCount),
        errorPct: numOrNull(ep.errorPct ?? ep.errorRatePct ?? ep.errorRatePercent),
        avgMs: numOrNull(ep.avgMs ?? ep.avgResponseTimeMs),
        minMs: numOrNull(ep.minMs ?? ep.minResponseTimeMs),
        maxMs: numOrNull(ep.maxMs ?? ep.maxResponseTimeMs),
        p90Ms: numOrNull(ep.p90Ms ?? ep.p90ResponseTimeMs),
        p95Ms: numOrNull(ep.p95Ms ?? ep.p95ResponseTimeMs),
        p99Ms: numOrNull(ep.p99Ms ?? ep.p99ResponseTimeMs),
        throughputRps: numOrNull(ep.throughputRps),
      };
    }
  } else if (rawSummary.endpoints && typeof rawSummary.endpoints === 'object') {
    for (const [label, ep] of Object.entries(rawSummary.endpoints)) {
      if (!ep || typeof ep !== 'object') continue;
      endpoints[label] = {
        samples: intOrNull(ep.samples ?? ep.requests),
        errors: intOrNull(ep.errors ?? ep.errorCount),
        errorPct: numOrNull(ep.errorPct ?? ep.errorRatePct ?? ep.errorRatePercent),
        avgMs: numOrNull(ep.avgMs ?? ep.avgResponseTimeMs),
        minMs: numOrNull(ep.minMs ?? ep.minResponseTimeMs),
        maxMs: numOrNull(ep.maxMs ?? ep.maxResponseTimeMs),
        p90Ms: numOrNull(ep.p90Ms ?? ep.p90ResponseTimeMs),
        p95Ms: numOrNull(ep.p95Ms ?? ep.p95ResponseTimeMs),
        p99Ms: numOrNull(ep.p99Ms ?? ep.p99ResponseTimeMs),
        throughputRps: numOrNull(ep.throughputRps),
      };
    }
  }

  return {
    totalRequests: intOrNull(rawSummary.totalRequests),
    errorCount: intOrNull(rawSummary.errorCount),
    errorRatePct: numOrNull(rawSummary.errorRatePct ?? rawSummary.errorRatePercent),
    avgResponseTimeMs: numOrNull(rawSummary.avgResponseTimeMs),
    minResponseTimeMs: numOrNull(rawSummary.minResponseTimeMs),
    maxResponseTimeMs: numOrNull(rawSummary.maxResponseTimeMs),
    p90ResponseTimeMs: numOrNull(rawSummary.p90ResponseTimeMs),
    p95ResponseTimeMs: numOrNull(rawSummary.p95ResponseTimeMs),
    p99ResponseTimeMs: numOrNull(rawSummary.p99ResponseTimeMs),
    throughputRps: numOrNull(rawSummary.throughputRps),
    receivedKBPerSec: numOrNull(rawSummary.receivedKBPerSec),
    sentKBPerSec: numOrNull(rawSummary.sentKBPerSec),
    peakConcurrentUsers: intOrNull(rawSummary.peakConcurrentUsers),
    durationSeconds: numOrNull(rawSummary.durationSeconds),
    units: rawSummary.units || MEASUREMENT_UNITS,
    endpoints,
  };
}

module.exports = {
  REQUIRED_JTL_COLUMNS,
  MEASUREMENT_UNITS,
  parseCsvLine,
  validateJtlOwnership,
  parseJtlContent,
  parseJtlFile,
  normalizeSummary,
};
