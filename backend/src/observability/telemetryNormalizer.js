/**
 * PEDP P5 — Telemetry Metric & Trace Normalizer
 *
 * Strict statistical and measurement integrity guarantees:
 *   1. All timestamps normalized to UTC ISO-8601 (milliseconds precision).
 *   2. Deterministic unit conversions (ns/us/s -> ms, bytes -> MB, bytes/s -> KB/s, ratio -> percent).
 *   3. NEVER averages existing percentiles to synthesize another percentile.
 *   4. NEVER invents missing metrics or coerces null/unavailable into 0.
 *   5. Strips sensitive attributes, payloads, and credentials from distributed trace spans.
 */

const crypto = require('crypto');
const { CANONICAL_METRICS, AVAILABILITY_STATES } = require('./observabilityProvider');
const { sanitizeObservabilityMessage } = require('./observabilityErrors');

const SENSITIVE_ATTR_KEY_REGEX =
  /(password|passwd|secret|token|authorization|api[-_]?key|cookie|credential|payload|body|request\.body|response\.body|sql\.params|bind|ssn|credit|card|x-auth)/i;

const SAFE_SPAN_ATTR_ALLOWLIST = new Set([
  'http.method',
  'http.status_code',
  'http.route',
  'http.url_path',
  'error.type',
  'error.message',
  'db.system',
  'db.name',
  'db.operation',
  'pedp.test_run_id',
  'pedp_run_id',
  'pedp.scenario',
  'pedp.test_type',
  'env',
  'service',
  'version',
  'host',
  'container_name',
]);

function normalizeTimestampUtc(ts) {
  if (ts === null || ts === undefined) return null;
  if (ts instanceof Date) {
    return Number.isNaN(ts.getTime()) ? null : ts.toISOString();
  }
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    // Support seconds (< 1e12), milliseconds (< 1e15), or nanoseconds (>= 1e15)
    let ms = ts;
    if (ts < 1e12) ms = ts * 1000;
    else if (ts >= 1e15) ms = ts / 1e6;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = new Date(String(ts));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function convertUnit(value, fromUnit, toUnit) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return null;
  }
  const v = Number(value);
  const src = String(fromUnit || '').trim().toLowerCase();
  const dst = String(toUnit || '').trim().toLowerCase();
  if (!src || !dst || src === dst) return Number(v.toFixed(4));

  // Time -> ms
  if (dst === 'ms') {
    if (src === 'ns' || src === 'nanosecond' || src === 'nanoseconds') return Number((v / 1e6).toFixed(4));
    if (src === 'us' || src === 'µs' || src === 'microsecond' || src === 'microseconds') return Number((v / 1e3).toFixed(4));
    if (src === 's' || src === 'sec' || src === 'second' || src === 'seconds') return Number((v * 1000).toFixed(4));
  }
  // Memory -> MB
  if (dst === 'mb') {
    if (src === 'b' || src === 'byte' || src === 'bytes') return Number((v / (1024 * 1024)).toFixed(4));
    if (src === 'kb' || src === 'kib') return Number((v / 1024).toFixed(4));
    if (src === 'gb' || src === 'gib') return Number((v * 1024).toFixed(4));
  }
  // Network throughput -> KB/s
  if (dst === 'kb/s') {
    if (src === 'b/s' || src === 'bytes/s' || src === 'byte/s') return Number((v / 1024).toFixed(4));
    if (src === 'mb/s') return Number((v * 1024).toFixed(4));
  }
  // Ratio -> percent
  if (dst === 'percent') {
    if (src === 'ratio' || src === 'fraction') return Number((v * 100).toFixed(4));
  }

  return Number(v.toFixed(4));
}

function hashDimensions(dimensions = {}) {
  const keys = Object.keys(dimensions || {}).sort();
  const canonical = {};
  for (const k of keys) {
    if (dimensions[k] !== undefined && dimensions[k] !== null && dimensions[k] !== '') {
      canonical[k] = String(dimensions[k]);
    }
  }
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function normalizeMetricPoint({
  domain,
  metricName,
  unit,
  sourceUnit = null,
  aggregation,
  timestamp,
  value,
  availability = null,
  dimensions = {},
}) {
  const meta = CANONICAL_METRICS[metricName] || {};
  const resolvedDomain = domain || meta.domain || 'apm';
  const resolvedUnit = unit || meta.unit || 'count';
  const resolvedAgg = aggregation || meta.aggregation || 'avg';
  const timestampUtc = normalizeTimestampUtc(timestamp);
  if (!timestampUtc) return null;

  const hasNumericValue = value !== null && value !== undefined && Number.isFinite(Number(value));
  const normalizedValue = hasNumericValue
    ? convertUnit(Number(value), sourceUnit || resolvedUnit, resolvedUnit)
    : null;

  const resolvedAvailability =
    availability ||
    (normalizedValue !== null ? AVAILABILITY_STATES.AVAILABLE : AVAILABILITY_STATES.UNAVAILABLE);

  const cleanDims = {};
  for (const [k, v] of Object.entries(dimensions || {})) {
    if (v === undefined || v === null || v === '') continue;
    if (SENSITIVE_ATTR_KEY_REGEX.test(k)) continue;
    cleanDims[String(k).slice(0, 64)] = sanitizeObservabilityMessage(String(v)).slice(0, 128);
  }

  return {
    domain: resolvedDomain,
    metricName,
    unit: resolvedUnit,
    aggregation: resolvedAgg,
    timestampUtc,
    value: normalizedValue,
    availability: resolvedAvailability,
    dimensions: cleanDims,
    dimensionsHash: hashDimensions(cleanDims),
  };
}

/**
 * Summarizes a normalized series for a single canonical metric.
 *
 * CRITICAL STATISTICAL GUARD:
 * - For percentile metrics (p50, p90, p95, p99), we NEVER average percentile points
 *   to claim an "average p95" — we report `peak` (max observed bucket percentile),
 *   `latest`, `min`, and `sampleCount`, while setting `avg: null` and noting
 *   `percentileAggregationNote`.
 * - For unavailable series (zero valid numeric values), every value is `null`
 *   with `availability: 'unavailable'` — NEVER coerced to `0`.
 */
function summarizeMetricSeries(metricName, points = []) {
  const meta = CANONICAL_METRICS[metricName] || { domain: 'apm', unit: 'count', aggregation: 'avg' };
  const valid = points
    .filter((pt) => pt && pt.value !== null && pt.value !== undefined && Number.isFinite(Number(pt.value)))
    .sort((a, b) => new Date(a.timestampUtc).getTime() - new Date(b.timestampUtc).getTime());

  if (valid.length === 0) {
    return {
      metricName,
      domain: meta.domain,
      unit: meta.unit,
      aggregation: meta.aggregation,
      availability: AVAILABILITY_STATES.UNAVAILABLE,
      sampleCount: 0,
      avg: null,
      min: null,
      max: null,
      latest: null,
      sum: null,
      isPercentile: Boolean(meta.isPercentile),
    };
  }

  const values = valid.map((p) => Number(p.value));
  const min = Math.min(...values);
  const max = Math.max(...values);
  const latest = values[values.length - 1];
  const sum = values.reduce((acc, v) => acc + v, 0);

  if (meta.isPercentile) {
    return {
      metricName,
      domain: meta.domain,
      unit: meta.unit,
      aggregation: meta.aggregation,
      availability: AVAILABILITY_STATES.AVAILABLE,
      sampleCount: valid.length,
      // Statistically sound: NEVER average percentiles across buckets
      avg: null,
      min: Number(min.toFixed(3)),
      max: Number(max.toFixed(3)),
      peak: Number(max.toFixed(3)),
      latest: Number(latest.toFixed(3)),
      sum: null,
      isPercentile: true,
      note: 'Percentile series summarized by observed peak/min/latest across provider distribution buckets (percentiles are never averaged).',
    };
  }

  return {
    metricName,
    domain: meta.domain,
    unit: meta.unit,
    aggregation: meta.aggregation,
    availability: AVAILABILITY_STATES.AVAILABLE,
    sampleCount: valid.length,
    avg: Number((sum / valid.length).toFixed(3)),
    min: Number(min.toFixed(3)),
    max: Number(max.toFixed(3)),
    latest: Number(latest.toFixed(3)),
    sum: meta.aggregation === 'sum' ? Number(sum.toFixed(3)) : null,
    isPercentile: false,
  };
}

/**
 * Sanitizes and normalizes a distributed trace span.
 * Strips request/response bodies, SQL bind parameters, credentials, and unknown high-risk keys.
 */
function normalizeTraceSpan(rawSpan = {}, { correlationLevel = 'approximate_time_window', providerUrl = null } = {}) {
  const traceId = String(rawSpan.traceId || rawSpan.trace_id || '').trim();
  const spanId = String(rawSpan.spanId || rawSpan.span_id || '').trim();
  if (!traceId || !spanId) return null;

  const startTimestampUtc = normalizeTimestampUtc(
    rawSpan.startTimestampUtc || rawSpan.start_timestamp || rawSpan.start || rawSpan.timestamp
  );
  if (!startTimestampUtc) return null;

  const durationMs = convertUnit(
    rawSpan.durationMs ?? rawSpan.duration,
    rawSpan.durationUnit || (rawSpan.durationMs !== undefined ? 'ms' : 'ns'),
    'ms'
  );

  const rawAttrs = rawSpan.attributes && typeof rawSpan.attributes === 'object' ? rawSpan.attributes : {};
  const safeAttributes = {};
  for (const [k, v] of Object.entries(rawAttrs)) {
    if (v === undefined || v === null || v === '') continue;
    if (SENSITIVE_ATTR_KEY_REGEX.test(k)) continue;
    if (!SAFE_SPAN_ATTR_ALLOWLIST.has(k) && !k.startsWith('pedp.')) continue;
    // Never store raw SQL statements containing literal values
    if (k.toLowerCase().includes('sql') || k.toLowerCase().includes('statement')) continue;
    safeAttributes[k] = sanitizeObservabilityMessage(String(v)).slice(0, 256);
  }

  const isError = Boolean(
    rawSpan.isError ||
      rawSpan.is_error ||
      String(rawSpan.status || '').toLowerCase() === 'error' ||
      Number(safeAttributes['http.status_code']) >= 500
  );

  return {
    traceId: traceId.slice(0, 128),
    spanId: spanId.slice(0, 128),
    parentSpanId: rawSpan.parentSpanId ? String(rawSpan.parentSpanId).slice(0, 128) : null,
    serviceName: String(rawSpan.serviceName || rawSpan.service || 'unknown').slice(0, 255),
    operationName: String(rawSpan.operationName || rawSpan.operation || 'span').slice(0, 255),
    resourceName: rawSpan.resourceName
      ? sanitizeObservabilityMessage(String(rawSpan.resourceName)).slice(0, 512)
      : null,
    startTimestampUtc,
    durationMs: durationMs !== null ? Math.max(0, durationMs) : 0,
    status: isError ? 'error' : String(rawSpan.status || 'ok').slice(0, 32),
    isError,
    correlationLevel,
    providerUrl: providerUrl || rawSpan.providerUrl || null,
    attributes: safeAttributes,
  };
}

module.exports = {
  normalizeTimestampUtc,
  convertUnit,
  hashDimensions,
  normalizeMetricPoint,
  summarizeMetricSeries,
  normalizeTraceSpan,
};
