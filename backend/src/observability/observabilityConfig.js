/**
 * PEDP P5 — Observability Configuration & Allowlisted Provider Destinations
 *
 * Centralizes bounded timeouts, retry policies, circuit breaker settings,
 * retention defaults, query window limits, and strictly allowlisted Datadog sites.
 */

const config = require('../config/env');

const ALLOWED_DATADOG_SITES = Object.freeze({
  'datadoghq.com': {
    apiBaseUrl: 'https://api.datadoghq.com',
    appBaseUrl: 'https://app.datadoghq.com',
    region: 'US1',
  },
  'us3.datadoghq.com': {
    apiBaseUrl: 'https://api.us3.datadoghq.com',
    appBaseUrl: 'https://us3.datadoghq.com',
    region: 'US3',
  },
  'us5.datadoghq.com': {
    apiBaseUrl: 'https://api.us5.datadoghq.com',
    appBaseUrl: 'https://us5.datadoghq.com',
    region: 'US5',
  },
  'datadoghq.eu': {
    apiBaseUrl: 'https://api.datadoghq.eu',
    appBaseUrl: 'https://app.datadoghq.eu',
    region: 'EU1',
  },
  'ap1.datadoghq.com': {
    apiBaseUrl: 'https://api.ap1.datadoghq.com',
    appBaseUrl: 'https://ap1.datadoghq.com',
    region: 'AP1',
  },
  'ddog-gov.com': {
    apiBaseUrl: 'https://api.ddog-gov.com',
    appBaseUrl: 'https://app.ddog-gov.com',
    region: 'US1-FED',
  },
});

function toInt(val, fallback) {
  const n = Number.parseInt(val, 10);
  return Number.isFinite(n) ? n : fallback;
}

function toBool(val, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  return String(val).toLowerCase() === 'true';
}

function getObservabilityConfig(overrides = {}) {
  const base = config.observability || {};
  return {
    collectionIntervalMs: Math.max(
      1000,
      toInt(overrides.collectionIntervalMs ?? process.env.PEDP_OBS_COLLECTION_INTERVAL_MS, base.collectionIntervalMs || 15000)
    ),
    queryTimeoutMs: Math.max(
      500,
      toInt(overrides.queryTimeoutMs ?? process.env.PEDP_OBS_QUERY_TIMEOUT_MS, base.queryTimeoutMs || 10000)
    ),
    maxProviderConcurrency: Math.max(
      1,
      Math.min(16, toInt(overrides.maxProviderConcurrency ?? process.env.PEDP_OBS_MAX_CONCURRENCY, base.maxProviderConcurrency || 4))
    ),
    retryCount: Math.max(
      0,
      Math.min(5, toInt(overrides.retryCount ?? process.env.PEDP_OBS_RETRY_COUNT, base.retryCount ?? 2))
    ),
    retryBaseDelayMs: Math.max(
      25,
      toInt(overrides.retryBaseDelayMs ?? process.env.PEDP_OBS_RETRY_BASE_MS, base.retryBaseDelayMs || 400)
    ),
    circuitBreakerThreshold: Math.max(
      2,
      toInt(overrides.circuitBreakerThreshold ?? process.env.PEDP_OBS_CIRCUIT_THRESHOLD, base.circuitBreakerThreshold || 5)
    ),
    circuitBreakerResetMs: Math.max(
      1000,
      toInt(overrides.circuitBreakerResetMs ?? process.env.PEDP_OBS_CIRCUIT_RESET_MS, base.circuitBreakerResetMs || 60000)
    ),
    metricsRetentionDays: Math.max(
      1,
      toInt(overrides.metricsRetentionDays ?? process.env.PEDP_OBS_METRICS_RETENTION_DAYS, base.metricsRetentionDays || 90)
    ),
    tracesRetentionDays: Math.max(
      1,
      toInt(overrides.tracesRetentionDays ?? process.env.PEDP_OBS_TRACES_RETENTION_DAYS, base.tracesRetentionDays || 14)
    ),
    maxQueryWindowSec: Math.max(
      60,
      toInt(overrides.maxQueryWindowSec ?? process.env.PEDP_OBS_MAX_QUERY_WINDOW_SEC, base.maxQueryWindowSec || 86400)
    ),
    maxRecordsPerRequest: Math.max(
      10,
      Math.min(5000, toInt(overrides.maxRecordsPerRequest ?? process.env.PEDP_OBS_MAX_RECORDS_PER_REQUEST, base.maxRecordsPerRequest || 1000))
    ),
    persistTraces: toBool(overrides.persistTraces ?? process.env.PEDP_OBS_PERSIST_TRACES, base.persistTraces || false),
    defaultPaddingSec: Math.max(
      0,
      toInt(overrides.defaultPaddingSec ?? process.env.PEDP_OBS_DEFAULT_WINDOW_PADDING_SEC, base.defaultPaddingSec ?? 60)
    ),
  };
}

function resolveDatadogSite(site = 'datadoghq.com') {
  const normalized = String(site || 'datadoghq.com').trim().toLowerCase();
  return ALLOWED_DATADOG_SITES[normalized] ? { site: normalized, ...ALLOWED_DATADOG_SITES[normalized] } : null;
}

module.exports = {
  ALLOWED_DATADOG_SITES,
  getObservabilityConfig,
  resolveDatadogSite,
};
