/**
 * PEDP P5 — Telemetry, Provider, Mapping & Time-Window Validator
 *
 * Security controls:
 *   - Strictly restricts Datadog sites to documented allowlisted regions (prevents SSRF / arbitrary hosts).
 *   - Validates admin custom metric overrides against a strict safe metric/tag grammar (blocks arbitrary queries).
 *   - Validates time ranges against PEDP_OBS_MAX_QUERY_WINDOW_SEC.
 *   - Never accepts credentials in query strings or returns plaintext secrets.
 */

const { ALLOWED_DATADOG_SITES, resolveDatadogSite, getObservabilityConfig } = require('./observabilityConfig');
const { CANONICAL_METRICS } = require('./observabilityProvider');
const { ObservabilityValidationError } = require('./observabilityErrors');

const SAFE_KEY_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,126}$/;
const SAFE_TAG_KEY_REGEX = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;
const SAFE_TAG_VAL_REGEX = /^[a-zA-Z0-9_./:@-]{1,128}$/;
const SAFE_ENV_REF_REGEX = /^env:[A-Z][A-Z0-9_]{1,63}$/;
// Strict curated Datadog metric expression grammar: agg:metric.name{tag:val,...} or metric.name
const SAFE_METRIC_NAME_REGEX = /^[a-zA-Z][a-zA-Z0-9_.]{1,120}$/;
const SAFE_METRIC_AGG_REGEX = /^(avg|sum|min|max|p50|p75|p90|p95|p99)$/;

function validateProviderInput(input = {}, { isUpdate = false } = {}) {
  const errors = [];
  const providerType = String(input.providerType || 'datadog').trim().toLowerCase();

  if (!['datadog'].includes(providerType)) {
    errors.push(`providerType '${providerType}' is not currently supported (supported: datadog)`);
  }

  let providerKey = input.providerKey || input.id;
  if (!isUpdate) {
    if (!providerKey || !SAFE_KEY_REGEX.test(String(providerKey).trim())) {
      errors.push('providerKey must be 2-127 chars matching ^[a-zA-Z0-9][a-zA-Z0-9._-]+$');
    }
  }

  const displayName = String(input.displayName || providerKey || '').trim();
  if (!isUpdate && (!displayName || displayName.length > 255)) {
    errors.push('displayName is required and must be <= 255 characters');
  }

  // Strictly block arbitrary user-controlled baseUrl / SSRF destinations
  if (input.baseUrl !== undefined && input.baseUrl !== null && String(input.baseUrl).trim() !== '') {
    errors.push(
      'Arbitrary baseUrl overrides are prohibited for SSRF protection; select an allowlisted Datadog site instead'
    );
  }

  const siteInput = input.site || 'datadoghq.com';
  const siteInfo = resolveDatadogSite(siteInput);
  if (!siteInfo) {
    errors.push(
      `Unsupported Datadog site '${siteInput}'. Allowed sites: ${Object.keys(ALLOWED_DATADOG_SITES).join(', ')}`
    );
  }

  // Credentials validation (apiKey & appKey — plaintext or env:VAR_NAME)
  const creds = input.credentials || {};
  const apiKey = creds.apiKey ?? input.apiKey;
  const appKey = creds.appKey ?? input.appKey;

  if (!isUpdate) {
    if (!apiKey || typeof apiKey !== 'string' || apiKey.trim().length < 8) {
      errors.push('credentials.apiKey is required (minimum 8 characters or env:VAR_NAME reference)');
    }
    if (!appKey || typeof appKey !== 'string' || appKey.trim().length < 8) {
      errors.push('credentials.appKey is required (minimum 8 characters or env:VAR_NAME reference)');
    }
  }

  if (apiKey && String(apiKey).startsWith('env:') && !SAFE_ENV_REF_REGEX.test(String(apiKey).trim())) {
    errors.push('credentials.apiKey env reference must match env:UPPER_SNAKE_CASE');
  }
  if (appKey && String(appKey).startsWith('env:') && !SAFE_ENV_REF_REGEX.test(String(appKey).trim())) {
    errors.push('credentials.appKey env reference must match env:UPPER_SNAKE_CASE');
  }

  // Optional provider config (orgName, timeoutMs, etc.)
  const cfg = input.config && typeof input.config === 'object' ? { ...input.config } : {};
  if (cfg.orgName !== undefined && String(cfg.orgName).length > 128) {
    errors.push('config.orgName must be <= 128 characters');
  }

  if (errors.length > 0) {
    throw new ObservabilityValidationError('Invalid observability provider configuration', errors);
  }

  return {
    providerKey: providerKey ? String(providerKey).trim() : undefined,
    providerType,
    displayName,
    site: siteInfo.site,
    baseUrl: siteInfo.apiBaseUrl,
    credentials: {
      ...(apiKey !== undefined && apiKey !== '' ? { apiKey: String(apiKey).trim() } : {}),
      ...(appKey !== undefined && appKey !== '' ? { appKey: String(appKey).trim() } : {}),
    },
    config: {
      orgName: cfg.orgName ? String(cfg.orgName).trim() : undefined,
      region: siteInfo.region,
      appBaseUrl: siteInfo.appBaseUrl,
      ...(cfg.defaultTags && typeof cfg.defaultTags === 'object'
        ? { defaultTags: validateTagsObject(cfg.defaultTags, 'config.defaultTags') }
        : {}),
    },
  };
}

function validateTagsObject(rawTags, fieldName = 'customTags') {
  if (rawTags === undefined || rawTags === null) return {};
  if (typeof rawTags !== 'object' || Array.isArray(rawTags)) {
    throw new ObservabilityValidationError(`${fieldName} must be a key-value object`);
  }
  const clean = {};
  const entries = Object.entries(rawTags);
  if (entries.length > 32) {
    throw new ObservabilityValidationError(`${fieldName} cannot exceed 32 tags`);
  }
  for (const [k, v] of entries) {
    const key = String(k).trim();
    const val = String(v ?? '').trim();
    if (!SAFE_TAG_KEY_REGEX.test(key)) {
      throw new ObservabilityValidationError(`${fieldName} has invalid tag key '${key}'`);
    }
    if (!SAFE_TAG_VAL_REGEX.test(val)) {
      throw new ObservabilityValidationError(`${fieldName} has invalid tag value for '${key}'`);
    }
    clean[key] = val;
  }
  return clean;
}

/**
 * Validates admin-defined metric overrides strictly against canonical metric names
 * and safe metric/aggregation identifiers (never arbitrary raw query strings).
 */
function validateCustomMetricQueries(rawOverrides = {}) {
  if (!rawOverrides || typeof rawOverrides !== 'object' || Array.isArray(rawOverrides)) {
    return {};
  }
  const clean = {};
  const errors = [];
  for (const [canonicalKey, override] of Object.entries(rawOverrides)) {
    if (!CANONICAL_METRICS[canonicalKey]) {
      errors.push(`Unknown canonical metric key '${canonicalKey}'`);
      continue;
    }
    if (typeof override === 'string') {
      const m = override.trim();
      if (!SAFE_METRIC_NAME_REGEX.test(m)) {
        errors.push(`Invalid provider metric name '${m}' for '${canonicalKey}'`);
        continue;
      }
      clean[canonicalKey] = { metric: m };
    } else if (override && typeof override === 'object') {
      const m = String(override.metric || '').trim();
      const agg = override.aggregation ? String(override.aggregation).trim().toLowerCase() : undefined;
      if (!SAFE_METRIC_NAME_REGEX.test(m)) {
        errors.push(`Invalid provider metric name '${m}' for '${canonicalKey}'`);
        continue;
      }
      if (agg && !SAFE_METRIC_AGG_REGEX.test(agg)) {
        errors.push(`Invalid aggregation '${agg}' for '${canonicalKey}'`);
        continue;
      }
      const extraTags = override.tags ? validateTagsObject(override.tags, `customMetricQueries.${canonicalKey}.tags`) : undefined;
      clean[canonicalKey] = { metric: m, ...(agg ? { aggregation: agg } : {}), ...(extraTags ? { tags: extraTags } : {}) };
    } else {
      errors.push(`Invalid override format for '${canonicalKey}'`);
    }
  }
  if (errors.length > 0) {
    throw new ObservabilityValidationError('Invalid custom metric query overrides', errors);
  }
  return clean;
}

function validateInfraEntities(rawEntities = []) {
  if (rawEntities === undefined || rawEntities === null) return [];
  if (!Array.isArray(rawEntities)) {
    throw new ObservabilityValidationError('infraEntities must be an array');
  }
  if (rawEntities.length > 64) {
    throw new ObservabilityValidationError('infraEntities cannot exceed 64 entities per mapping');
  }
  return rawEntities.map((entity, idx) => {
    if (!entity || typeof entity !== 'object') {
      throw new ObservabilityValidationError(`infraEntities[${idx}] must be an object`);
    }
    const entityType = String(entity.type || 'host').trim().toLowerCase();
    if (!['host', 'container', 'pod', 'cluster', 'service'].includes(entityType)) {
      throw new ObservabilityValidationError(
        `infraEntities[${idx}].type must be one of host, container, pod, cluster, service`
      );
    }
    const name = String(entity.name || '').trim();
    if (!name || !SAFE_TAG_VAL_REGEX.test(name)) {
      throw new ObservabilityValidationError(`infraEntities[${idx}].name contains invalid characters`);
    }
    const tagKey = String(
      entity.tagKey || (entityType === 'container' ? 'container_name' : entityType === 'pod' ? 'pod_name' : 'host')
    ).trim();
    if (!SAFE_TAG_KEY_REGEX.test(tagKey)) {
      throw new ObservabilityValidationError(`infraEntities[${idx}].tagKey is invalid`);
    }
    return { type: entityType, name, tagKey };
  });
}

function validateMappingInput(input = {}, { isUpdate = false } = {}) {
  const errors = [];
  const mappingKey = input.mappingKey || input.id;
  if (!isUpdate && mappingKey && !SAFE_KEY_REGEX.test(String(mappingKey).trim())) {
    errors.push('mappingKey must match ^[a-zA-Z0-9][a-zA-Z0-9._-]+$');
  }
  if (!isUpdate && !input.providerId && !input.providerKey) {
    errors.push('providerId or providerKey is required');
  }
  if (!isUpdate && (!input.applicationId || !SAFE_KEY_REGEX.test(String(input.applicationId).trim()))) {
    errors.push('applicationId is required');
  }
  if (input.environmentId !== undefined && input.environmentId !== null && input.environmentId !== '') {
    if (!SAFE_KEY_REGEX.test(String(input.environmentId).trim())) {
      errors.push('environmentId contains invalid characters');
    }
  }
  const providerService = String(input.providerService || '').trim();
  const providerEnv = String(input.providerEnv || '').trim();
  if (!isUpdate && (!providerService || !SAFE_TAG_VAL_REGEX.test(providerService))) {
    errors.push('providerService is required and must be a valid provider service tag');
  }
  if (!isUpdate && (!providerEnv || !SAFE_TAG_VAL_REGEX.test(providerEnv))) {
    errors.push('providerEnv is required and must be a valid provider environment tag');
  }
  if (errors.length > 0) {
    throw new ObservabilityValidationError('Invalid observability application mapping', errors);
  }

  const customTags = validateTagsObject(input.customTags || {}, 'customTags');
  const infraEntities = validateInfraEntities(input.infraEntities || []);
  const customMetricQueries = validateCustomMetricQueries(input.customMetricQueries || {});

  // Database config explicitly distinguishes target app DB from PEDP's own DB
  const rawDb = input.dbConfig && typeof input.dbConfig === 'object' ? input.dbConfig : {};
  const dbConfig = {
    engine: String(rawDb.engine || 'postgresql').trim().toLowerCase(),
    targetDbInstance: rawDb.targetDbInstance ? String(rawDb.targetDbInstance).trim() : null,
    targetDbHost: rawDb.targetDbHost ? String(rawDb.targetDbHost).trim() : null,
    targetDbName: rawDb.targetDbName ? String(rawDb.targetDbName).trim() : null,
    role: 'target_application_database', // Always explicitly tagged as target app DB, never PEDP DB
    maxConnections: Number.isFinite(Number(rawDb.maxConnections)) && Number(rawDb.maxConnections) > 0
      ? Number(rawDb.maxConnections)
      : null,
  };

  const rawRuntime = input.runtimeConfig && typeof input.runtimeConfig === 'object' ? input.runtimeConfig : {};
  const runtimeConfig = {
    runtime: String(rawRuntime.runtime || 'nodejs').trim().toLowerCase(),
    instrumented: Boolean(rawRuntime.instrumented),
    metricPrefix: rawRuntime.metricPrefix && SAFE_METRIC_NAME_REGEX.test(String(rawRuntime.metricPrefix).trim())
      ? String(rawRuntime.metricPrefix).trim()
      : 'runtime.node',
  };

  const rawCorr = input.correlationConfig && typeof input.correlationConfig === 'object' ? input.correlationConfig : {};
  const timeOffsetSec = Number.isFinite(Number(rawCorr.timeOffsetSec))
    ? Math.max(-300, Math.min(300, Number(rawCorr.timeOffsetSec)))
    : 0;
  const paddingBeforeSec = Number.isFinite(Number(rawCorr.paddingBeforeSec))
    ? Math.max(0, Math.min(600, Number(rawCorr.paddingBeforeSec)))
    : 30;
  const paddingAfterSec = Number.isFinite(Number(rawCorr.paddingAfterSec))
    ? Math.max(0, Math.min(600, Number(rawCorr.paddingAfterSec)))
    : 30;

  return {
    mappingKey: mappingKey ? String(mappingKey).trim() : undefined,
    providerId: input.providerId ? Number(input.providerId) : undefined,
    providerKey: input.providerKey ? String(input.providerKey).trim() : undefined,
    applicationId: input.applicationId ? String(input.applicationId).trim() : undefined,
    environmentId: input.environmentId ? String(input.environmentId).trim() : null,
    providerService: providerService || undefined,
    providerEnv: providerEnv || undefined,
    providerAppTag: input.providerAppTag ? String(input.providerAppTag).trim() : null,
    infraEntities,
    dbConfig,
    runtimeConfig,
    customTags,
    customMetricQueries,
    correlationConfig: {
      runIdTagKey: rawCorr.runIdTagKey && SAFE_TAG_KEY_REGEX.test(String(rawCorr.runIdTagKey))
        ? String(rawCorr.runIdTagKey)
        : 'pedp_run_id',
      timeOffsetSec,
      paddingBeforeSec,
      paddingAfterSec,
      customAttributes: validateTagsObject(rawCorr.customAttributes || {}, 'correlationConfig.customAttributes'),
    },
  };
}

function validateTimeWindow(fromInput, toInput, cfg = getObservabilityConfig()) {
  const fromDate = new Date(fromInput);
  const toDate = new Date(toInput);
  if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) {
    throw new ObservabilityValidationError('Invalid time window: from and to must be valid ISO-8601 UTC timestamps or epoch ms');
  }
  if (toDate.getTime() < fromDate.getTime()) {
    throw new ObservabilityValidationError('Invalid time window: to timestamp must be >= from timestamp');
  }
  const durationSec = (toDate.getTime() - fromDate.getTime()) / 1000;
  if (durationSec > cfg.maxQueryWindowSec) {
    throw new ObservabilityValidationError(
      `Requested time window (${Math.round(durationSec)}s) exceeds maximum permitted query window (${cfg.maxQueryWindowSec}s)`
    );
  }
  return {
    fromMs: fromDate.getTime(),
    toMs: toDate.getTime(),
    fromIso: fromDate.toISOString(),
    toIso: toDate.toISOString(),
    durationSec,
  };
}

module.exports = {
  SAFE_KEY_REGEX,
  SAFE_METRIC_NAME_REGEX,
  validateProviderInput,
  validateTagsObject,
  validateCustomMetricQueries,
  validateInfraEntities,
  validateMappingInput,
  validateTimeWindow,
};
