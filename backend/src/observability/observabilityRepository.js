/**
 * PEDP P5 — PostgreSQL Observability Persistence Repository
 *
 * Manages:
 *   - perf_observability_providers (with P1 AES-256-GCM encrypted credentials)
 *   - perf_observability_mappings
 *   - perf_telemetry_collection_runs (atomic duplicate-claim guard)
 *   - perf_telemetry_snapshots (immutable historical context)
 *   - perf_telemetry_metrics (idempotent batch inserts)
 *   - perf_telemetry_traces (retention-controlled, payload-free)
 *   - Audit logging via P3 perf_audit_events (zero secrets persisted)
 */

const crypto = require('crypto');
const db = require('../db/pool');
const { encryptSecret, decryptSecret } = require('../services/appConfigService');
const { recordAuditEventAsync } = require('../persistence/auditRepository');
const { NotFoundError, ConflictError } = require('../utils/errors');
const { ObservabilityValidationError, sanitizeObservabilityMessage } = require('./observabilityErrors');

function getQueryFn(pool = null) {
  return pool ? pool.query.bind(pool) : db.query;
}

function getPool(pool = null) {
  return pool || db.getPool();
}

function encryptProviderCredentials(credentials = {}, existingEncrypted = {}) {
  const out = { ...(existingEncrypted || {}) };
  for (const field of ['apiKey', 'appKey']) {
    if (credentials[field] === undefined || credentials[field] === null || credentials[field] === '') {
      continue;
    }
    const raw = String(credentials[field]).trim();
    if (raw.startsWith('env:')) {
      out[field] = { __env: raw };
    } else {
      out[field] = encryptSecret(raw);
    }
  }
  return out;
}

function resolveProviderCredentials(encryptedJson = {}) {
  const resolved = {};
  for (const field of ['apiKey', 'appKey']) {
    const entry = encryptedJson?.[field];
    if (!entry) {
      resolved[field] = '';
    } else if (entry.__env && typeof entry.__env === 'string' && entry.__env.startsWith('env:')) {
      const envName = entry.__env.slice(4);
      resolved[field] = process.env[envName] || '';
    } else if (entry.__enc === 'v1') {
      resolved[field] = decryptSecret(entry);
    } else {
      resolved[field] = '';
    }
  }
  return resolved;
}

function summarizeCredentialState(encryptedJson = {}) {
  const state = {};
  for (const field of ['apiKey', 'appKey']) {
    const entry = encryptedJson?.[field];
    if (!entry) {
      state[field] = { configured: false, mode: 'unset' };
    } else if (entry.__env) {
      state[field] = { configured: true, mode: 'env_reference', reference: entry.__env };
    } else if (entry.__enc === 'v1') {
      state[field] = { configured: true, mode: 'aes-256-gcm', value: '[REDACTED]' };
    } else {
      state[field] = { configured: false, mode: 'unset' };
    }
  }
  return state;
}

function mapProviderRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    providerKey: row.provider_key,
    providerType: row.provider_type,
    displayName: row.display_name,
    site: row.site,
    baseUrl: row.base_url,
    credentials: summarizeCredentialState(row.encrypted_credentials_json),
    config: row.config_json || {},
    capabilities: row.capabilities_json || {},
    healthStatus: row.health_status,
    lastHealthCheckAt: row.last_health_check_at ? new Date(row.last_health_check_at).toISOString() : null,
    lastHealthError: row.last_health_error || null,
    isActive: Boolean(row.is_active),
    archivedAt: row.archived_at ? new Date(row.archived_at).toISOString() : null,
    createdBy: row.created_by,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

function mapMappingRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    mappingKey: row.mapping_key,
    providerId: Number(row.provider_id),
    providerKey: row.provider_key || undefined,
    providerType: row.provider_type || undefined,
    providerSite: row.provider_site || undefined,
    applicationId: row.application_id,
    environmentId: row.environment_id || null,
    providerService: row.provider_service,
    providerEnv: row.provider_env,
    providerAppTag: row.provider_app_tag || null,
    infraEntities: row.infra_entities_json || [],
    dbConfig: row.db_config_json || {},
    runtimeConfig: row.runtime_config_json || {},
    customTags: row.custom_tags_json || {},
    customMetricQueries: row.custom_metric_queries_json || {},
    correlationConfig: row.correlation_config_json || {},
    isActive: Boolean(row.is_active),
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

function mapCollectionRunRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    collectionUid: row.collection_uid,
    runId: row.run_id,
    providerId: Number(row.provider_id),
    providerKey: row.provider_key || undefined,
    mappingId: row.mapping_id ? Number(row.mapping_id) : null,
    applicationId: row.application_id,
    environmentId: row.environment_id || null,
    status: row.status,
    triggerSource: row.trigger_source,
    windowStart: new Date(row.window_start).toISOString(),
    windowEnd: new Date(row.window_end).toISOString(),
    correlationLevel: row.correlation_level,
    correlationConfidence: Number(row.correlation_confidence || 0),
    correlationEvidence: row.correlation_evidence_json || {},
    availability: row.availability_json || {},
    metricsCollectedCount: Number(row.metrics_collected_count || 0),
    tracesCollectedCount: Number(row.traces_collected_count || 0),
    partialErrors: row.partial_errors_json || [],
    errorMessage: row.error_message || null,
    workerId: row.worker_id || null,
    startedAt: row.started_at ? new Date(row.started_at).toISOString() : null,
    completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
  };
}

// =============================================================================
// Providers CRUD
// =============================================================================

async function listProviders({ includeArchived = false, providerType = null, pool = null } = {}) {
  const queryFn = getQueryFn(pool);
  const clauses = [];
  const params = [];
  if (!includeArchived) clauses.push('is_active = TRUE');
  if (providerType) {
    params.push(String(providerType).toLowerCase());
    clauses.push(`provider_type = $${params.length}`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const res = await queryFn(
    `SELECT * FROM perf_observability_providers ${where} ORDER BY created_at DESC, id DESC`,
    params
  );
  return res.rows.map(mapProviderRow);
}

async function getProviderRowByIdOrKey(idOrKey, { pool = null } = {}) {
  const queryFn = getQueryFn(pool);
  const isNumeric = /^\d+$/.test(String(idOrKey));
  const res = await queryFn(
    isNumeric
      ? `SELECT * FROM perf_observability_providers WHERE id = $1 OR provider_key = $2 LIMIT 1`
      : `SELECT * FROM perf_observability_providers WHERE provider_key = $1 LIMIT 1`,
    isNumeric ? [Number(idOrKey), String(idOrKey)] : [String(idOrKey)]
  );
  return res.rows[0] || null;
}

async function getProvider(idOrKey, { pool = null } = {}) {
  const row = await getProviderRowByIdOrKey(idOrKey, { pool });
  if (!row) throw new NotFoundError(`Observability provider '${idOrKey}' not found`);
  return mapProviderRow(row);
}

async function getProviderWithSecretsInternal(idOrKey, { pool = null } = {}) {
  const row = await getProviderRowByIdOrKey(idOrKey, { pool });
  if (!row) return null;
  return {
    provider: mapProviderRow(row),
    credentials: resolveProviderCredentials(row.encrypted_credentials_json),
  };
}

async function createProvider(validated, { actor = 'dashboard-admin', ip = '', pool = null } = {}) {
  const queryFn = getQueryFn(pool);
  const encrypted = encryptProviderCredentials(validated.credentials, {});
  try {
    const res = await queryFn(
      `INSERT INTO perf_observability_providers
         (provider_key, provider_type, display_name, site, base_url,
          encrypted_credentials_json, config_json, created_by)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)
       RETURNING *`,
      [
        validated.providerKey,
        validated.providerType,
        validated.displayName,
        validated.site,
        validated.baseUrl,
        JSON.stringify(encrypted),
        JSON.stringify(validated.config || {}),
        actor,
      ]
    );
    const created = mapProviderRow(res.rows[0]);
    await recordAuditEventAsync({
      action: 'OBSERVABILITY_PROVIDER_CREATED',
      actor,
      entityType: 'observability_provider',
      entityId: created.providerKey,
      sourceIp: ip,
      outcome: 'allowed',
      metadata: {
        providerType: created.providerType,
        site: created.site,
        credentialModes: created.credentials,
      },
      pool,
    });
    return created;
  } catch (err) {
    if (err.code === '23505') {
      throw new ConflictError(`Observability provider '${validated.providerKey}' already exists`);
    }
    throw err;
  }
}

async function updateProvider(idOrKey, validated, { actor = 'dashboard-admin', ip = '', pool = null } = {}) {
  const existing = await getProviderRowByIdOrKey(idOrKey, { pool });
  if (!existing) throw new NotFoundError(`Observability provider '${idOrKey}' not found`);

  const hasCredRotation = Boolean(validated.credentials?.apiKey || validated.credentials?.appKey);
  const nextEncrypted = hasCredRotation
    ? encryptProviderCredentials(validated.credentials, existing.encrypted_credentials_json)
    : existing.encrypted_credentials_json;

  const nextDisplayName = validated.displayName || existing.display_name;
  const nextSite = validated.site || existing.site;
  const nextBaseUrl = validated.baseUrl || existing.base_url;
  const nextConfig = { ...(existing.config_json || {}), ...(validated.config || {}) };

  const queryFn = getQueryFn(pool);
  const res = await queryFn(
    `UPDATE perf_observability_providers
     SET display_name = $1,
         site = $2,
         base_url = $3,
         encrypted_credentials_json = $4::jsonb,
         config_json = $5::jsonb,
         updated_at = NOW()
     WHERE id = $6
     RETURNING *`,
    [
      nextDisplayName,
      nextSite,
      nextBaseUrl,
      JSON.stringify(nextEncrypted),
      JSON.stringify(nextConfig),
      existing.id,
    ]
  );

  const updated = mapProviderRow(res.rows[0]);
  await recordAuditEventAsync({
    action: hasCredRotation
      ? 'OBSERVABILITY_PROVIDER_CREDENTIALS_ROTATED'
      : 'OBSERVABILITY_PROVIDER_UPDATED',
    actor,
    entityType: 'observability_provider',
    entityId: updated.providerKey,
    sourceIp: ip,
    outcome: 'allowed',
    metadata: {
      providerType: updated.providerType,
      site: updated.site,
      credentialsRotated: hasCredRotation,
    },
    pool,
  });
  return updated;
}

async function updateProviderHealth(providerId, healthResult, capabilities = null, { pool = null } = {}) {
  const queryFn = getQueryFn(pool);
  const res = await queryFn(
    `UPDATE perf_observability_providers
     SET health_status = $1,
         last_health_check_at = NOW(),
         last_health_error = $2,
         capabilities_json = COALESCE($3::jsonb, capabilities_json),
         updated_at = NOW()
     WHERE id = $4
     RETURNING *`,
    [
      healthResult.status || (healthResult.healthy ? 'healthy' : 'unhealthy'),
      healthResult.error ? sanitizeObservabilityMessage(healthResult.error) : null,
      capabilities ? JSON.stringify(capabilities) : null,
      providerId,
    ]
  );
  return mapProviderRow(res.rows[0]);
}

async function archiveProvider(idOrKey, { actor = 'dashboard-admin', ip = '', pool = null } = {}) {
  const existing = await getProviderRowByIdOrKey(idOrKey, { pool });
  if (!existing) throw new NotFoundError(`Observability provider '${idOrKey}' not found`);

  const queryFn = getQueryFn(pool);
  const res = await queryFn(
    `UPDATE perf_observability_providers
     SET is_active = FALSE, archived_at = NOW(), updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [existing.id]
  );
  const archived = mapProviderRow(res.rows[0]);
  await recordAuditEventAsync({
    action: 'OBSERVABILITY_PROVIDER_ARCHIVED',
    actor,
    entityType: 'observability_provider',
    entityId: archived.providerKey,
    sourceIp: ip,
    outcome: 'allowed',
    metadata: { providerId: archived.id },
    pool,
  });
  return archived;
}

// =============================================================================
// Application / Environment Mappings CRUD
// =============================================================================

async function listMappings({ applicationId = null, environmentId = null, providerId = null, includeArchived = false, pool = null } = {}) {
  const queryFn = getQueryFn(pool);
  const clauses = [];
  const params = [];
  if (!includeArchived) clauses.push('m.is_active = TRUE');
  if (applicationId) {
    params.push(applicationId);
    clauses.push(`m.application_id = $${params.length}`);
  }
  if (environmentId) {
    params.push(environmentId);
    clauses.push(`(m.environment_id = $${params.length} OR m.environment_id IS NULL)`);
  }
  if (providerId) {
    params.push(Number(providerId));
    clauses.push(`m.provider_id = $${params.length}`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const res = await queryFn(
    `SELECT m.*, p.provider_key, p.provider_type, p.site AS provider_site
     FROM perf_observability_mappings m
     JOIN perf_observability_providers p ON p.id = m.provider_id
     ${where}
     ORDER BY m.environment_id NULLS LAST, m.created_at DESC`,
    params
  );
  return res.rows.map(mapMappingRow);
}

async function getMappingRowByIdOrKey(idOrKey, { pool = null } = {}) {
  const queryFn = getQueryFn(pool);
  const isNumeric = /^\d+$/.test(String(idOrKey));
  const res = await queryFn(
    isNumeric
      ? `SELECT m.*, p.provider_key, p.provider_type, p.site AS provider_site
         FROM perf_observability_mappings m
         JOIN perf_observability_providers p ON p.id = m.provider_id
         WHERE m.id = $1 OR m.mapping_key = $2 LIMIT 1`
      : `SELECT m.*, p.provider_key, p.provider_type, p.site AS provider_site
         FROM perf_observability_mappings m
         JOIN perf_observability_providers p ON p.id = m.provider_id
         WHERE m.mapping_key = $1 LIMIT 1`,
    isNumeric ? [Number(idOrKey), String(idOrKey)] : [String(idOrKey)]
  );
  return res.rows[0] || null;
}

async function createMapping(validated, { actor = 'dashboard-admin', ip = '', pool = null } = {}) {
  const providerRow = await getProviderRowByIdOrKey(validated.providerId || validated.providerKey, { pool });
  if (!providerRow) {
    throw new NotFoundError(`Observability provider '${validated.providerId || validated.providerKey}' not found`);
  }
  const mappingKey =
    validated.mappingKey ||
    `map-${validated.applicationId}-${validated.environmentId || 'all'}-${crypto.randomBytes(3).toString('hex')}`;

  const queryFn = getQueryFn(pool);
  try {
    const res = await queryFn(
      `INSERT INTO perf_observability_mappings
         (mapping_key, provider_id, application_id, environment_id,
          provider_service, provider_env, provider_app_tag,
          infra_entities_json, db_config_json, runtime_config_json,
          custom_tags_json, custom_metric_queries_json, correlation_config_json, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb,$13::jsonb,$14)
       RETURNING *`,
      [
        mappingKey,
        providerRow.id,
        validated.applicationId,
        validated.environmentId || null,
        validated.providerService,
        validated.providerEnv,
        validated.providerAppTag || null,
        JSON.stringify(validated.infraEntities || []),
        JSON.stringify(validated.dbConfig || {}),
        JSON.stringify(validated.runtimeConfig || {}),
        JSON.stringify(validated.customTags || {}),
        JSON.stringify(validated.customMetricQueries || {}),
        JSON.stringify(validated.correlationConfig || {}),
        actor,
      ]
    );
    const created = mapMappingRow({
      ...res.rows[0],
      provider_key: providerRow.provider_key,
      provider_type: providerRow.provider_type,
      provider_site: providerRow.site,
    });
    await recordAuditEventAsync({
      action: 'OBSERVABILITY_MAPPING_CREATED',
      actor,
      entityType: 'observability_mapping',
      entityId: created.mappingKey,
      sourceIp: ip,
      outcome: 'allowed',
      metadata: {
        providerKey: providerRow.provider_key,
        applicationId: created.applicationId,
        environmentId: created.environmentId,
        providerService: created.providerService,
        providerEnv: created.providerEnv,
      },
      pool,
    });
    return created;
  } catch (err) {
    if (err.code === '23505') {
      throw new ConflictError(`Observability mapping '${mappingKey}' already exists`);
    }
    if (err.code === '23503') {
      throw new ObservabilityValidationError(
        `Referenced application '${validated.applicationId}' or environment '${validated.environmentId}' does not exist`
      );
    }
    throw err;
  }
}

async function updateMapping(idOrKey, validated, { actor = 'dashboard-admin', ip = '', pool = null } = {}) {
  const existing = await getMappingRowByIdOrKey(idOrKey, { pool });
  if (!existing) throw new NotFoundError(`Observability mapping '${idOrKey}' not found`);

  const queryFn = getQueryFn(pool);
  const res = await queryFn(
    `UPDATE perf_observability_mappings
     SET provider_service = $1,
         provider_env = $2,
         provider_app_tag = $3,
         infra_entities_json = $4::jsonb,
         db_config_json = $5::jsonb,
         runtime_config_json = $6::jsonb,
         custom_tags_json = $7::jsonb,
         custom_metric_queries_json = $8::jsonb,
         correlation_config_json = $9::jsonb,
         updated_at = NOW()
     WHERE id = $10
     RETURNING *`,
    [
      validated.providerService || existing.provider_service,
      validated.providerEnv || existing.provider_env,
      validated.providerAppTag !== undefined ? validated.providerAppTag : existing.provider_app_tag,
      JSON.stringify(validated.infraEntities !== undefined ? validated.infraEntities : existing.infra_entities_json),
      JSON.stringify(validated.dbConfig || existing.db_config_json),
      JSON.stringify(validated.runtimeConfig || existing.runtime_config_json),
      JSON.stringify(validated.customTags || existing.custom_tags_json),
      JSON.stringify(validated.customMetricQueries || existing.custom_metric_queries_json),
      JSON.stringify(validated.correlationConfig || existing.correlation_config_json),
      existing.id,
    ]
  );

  const updated = mapMappingRow({
    ...res.rows[0],
    provider_key: existing.provider_key,
    provider_type: existing.provider_type,
    provider_site: existing.provider_site,
  });

  await recordAuditEventAsync({
    action: 'OBSERVABILITY_MAPPING_UPDATED',
    actor,
    entityType: 'observability_mapping',
    entityId: updated.mappingKey,
    sourceIp: ip,
    outcome: 'allowed',
    metadata: {
      providerService: updated.providerService,
      providerEnv: updated.providerEnv,
    },
    pool,
  });
  return updated;
}

async function deleteMapping(idOrKey, { actor = 'dashboard-admin', ip = '', pool = null } = {}) {
  const existing = await getMappingRowByIdOrKey(idOrKey, { pool });
  if (!existing) throw new NotFoundError(`Observability mapping '${idOrKey}' not found`);

  const queryFn = getQueryFn(pool);
  const res = await queryFn(
    `UPDATE perf_observability_mappings
     SET is_active = FALSE, archived_at = NOW(), updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [existing.id]
  );
  const archived = mapMappingRow({ ...res.rows[0], provider_key: existing.provider_key });
  await recordAuditEventAsync({
    action: 'OBSERVABILITY_MAPPING_ARCHIVED',
    actor,
    entityType: 'observability_mapping',
    entityId: archived.mappingKey,
    sourceIp: ip,
    outcome: 'allowed',
    metadata: { mappingId: archived.id },
    pool,
  });
  return archived;
}

// =============================================================================
// Atomic Collection Claims, Immutable Snapshots, Idempotent Metrics & Traces
// =============================================================================

/**
 * Atomically claims a telemetry collection slot for (runId, providerId, windowStart, windowEnd).
 * Returns `{ claimed: false, existing }` if an overlapping PENDING/RUNNING collection already exists!
 */
async function claimCollectionRun({
  runId,
  providerId,
  mappingId = null,
  applicationId,
  environmentId = null,
  triggerSource = 'manual',
  windowStart,
  windowEnd,
  workerId = 'pedp-worker',
  pool = null,
}) {
  const queryFn = getQueryFn(pool);
  const collectionUid = `col-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    const res = await queryFn(
      `INSERT INTO perf_telemetry_collection_runs
         (collection_uid, run_id, provider_id, mapping_id, application_id, environment_id,
          status, trigger_source, window_start, window_end, worker_id, started_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'RUNNING', $7, $8::timestamptz, $9::timestamptz, $10, NOW())
       RETURNING *`,
      [
        collectionUid,
        runId,
        providerId,
        mappingId,
        applicationId,
        environmentId,
        triggerSource,
        windowStart,
        windowEnd,
        workerId,
      ]
    );
    return { claimed: true, collectionRun: mapCollectionRunRow(res.rows[0]) };
  } catch (err) {
    if (err.code === '23505') {
      const existing = await queryFn(
        `SELECT * FROM perf_telemetry_collection_runs
         WHERE run_id = $1 AND provider_id = $2 AND window_start = $3::timestamptz AND window_end = $4::timestamptz
           AND status IN ('PENDING', 'RUNNING')
         LIMIT 1`,
        [runId, providerId, windowStart, windowEnd]
      );
      return {
        claimed: false,
        existing: mapCollectionRunRow(existing.rows[0]),
      };
    }
    throw err;
  }
}

async function finalizeCollectionAndPersistSnapshot({
  collectionRunId,
  runId,
  providerId,
  mappingId = null,
  applicationId,
  environmentId = null,
  status,
  windowStart,
  windowEnd,
  executionWindows = {},
  correlation = {},
  availability = {},
  summary = {},
  bottleneckIndicators = [],
  coverage = {},
  metrics = [],
  traces = [],
  persistTraces = false,
  partialErrors = [],
  errorMessage = null,
  pool = null,
}) {
  const client = await getPool(pool).connect();
  try {
    await client.query('BEGIN');

    let snapshotRow = null;
    let insertedMetrics = 0;
    let insertedTraces = 0;

    if (status === 'COMPLETED' || status === 'PARTIAL') {
      const snapshotUid = `snap-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      const snapRes = await client.query(
        `INSERT INTO perf_telemetry_snapshots
           (snapshot_uid, collection_run_id, run_id, provider_id, mapping_id,
            application_id, environment_id, window_start, window_end,
            execution_windows_json, summary_json, bottleneck_indicators_json,
            coverage_json, correlation_json)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::timestamptz,$9::timestamptz,$10::jsonb,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb)
         RETURNING *`,
        [
          snapshotUid,
          collectionRunId,
          runId,
          providerId,
          mappingId,
          applicationId,
          environmentId,
          windowStart,
          windowEnd,
          JSON.stringify(executionWindows || {}),
          JSON.stringify(summary || {}),
          JSON.stringify(bottleneckIndicators || []),
          JSON.stringify(coverage || {}),
          JSON.stringify(correlation || {}),
        ]
      );
      snapshotRow = snapRes.rows[0];

      // Idempotent metric writes (ON CONFLICT DO NOTHING)
      for (const m of metrics || []) {
        const mRes = await client.query(
          `INSERT INTO perf_telemetry_metrics
             (snapshot_id, run_id, provider_id, application_id, environment_id,
              domain, metric_name, unit, aggregation, timestamp_utc, value,
              availability, dimensions_json, dimensions_hash)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,$11,$12,$13::jsonb,$14)
           ON CONFLICT (snapshot_id, domain, metric_name, aggregation, timestamp_utc, dimensions_hash)
           DO NOTHING`,
          [
            snapshotRow.id,
            runId,
            providerId,
            applicationId,
            environmentId,
            m.domain,
            m.metricName,
            m.unit,
            m.aggregation,
            m.timestampUtc,
            m.value,
            m.availability,
            JSON.stringify(m.dimensions || {}),
            m.dimensionsHash,
          ]
        );
        insertedMetrics += mRes.rowCount || 0;
      }

      if (persistTraces && Array.isArray(traces) && traces.length > 0) {
        for (const tr of traces) {
          const tRes = await client.query(
            `INSERT INTO perf_telemetry_traces
               (snapshot_id, run_id, provider_id, application_id, environment_id,
                trace_id, span_id, parent_span_id, service_name, operation_name,
                resource_name, start_timestamp_utc, duration_ms, status, is_error,
                correlation_level, provider_url, attributes_json)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::timestamptz,$13,$14,$15,$16,$17,$18::jsonb)
             ON CONFLICT (snapshot_id, trace_id, span_id)
             DO NOTHING`,
            [
              snapshotRow.id,
              runId,
              providerId,
              applicationId,
              environmentId,
              tr.traceId,
              tr.spanId,
              tr.parentSpanId || null,
              tr.serviceName,
              tr.operationName,
              tr.resourceName || null,
              tr.startTimestampUtc,
              tr.durationMs,
              tr.status,
              Boolean(tr.isError),
              tr.correlationLevel || 'approximate_time_window',
              tr.providerUrl || null,
              JSON.stringify(tr.attributes || {}),
            ]
          );
          insertedTraces += tRes.rowCount || 0;
        }
      }
    }

    const colRes = await client.query(
      `UPDATE perf_telemetry_collection_runs
       SET status = $1,
           correlation_level = $2,
           correlation_confidence = $3,
           correlation_evidence_json = $4::jsonb,
           availability_json = $5::jsonb,
           metrics_collected_count = $6,
           traces_collected_count = $7,
           partial_errors_json = $8::jsonb,
           error_message = $9,
           completed_at = NOW()
       WHERE id = $10
       RETURNING *`,
      [
        status,
        correlation?.level || 'unavailable',
        Number(correlation?.confidence || 0),
        JSON.stringify(correlation?.evidence || {}),
        JSON.stringify(availability || {}),
        insertedMetrics,
        insertedTraces,
        JSON.stringify(partialErrors || []),
        errorMessage ? sanitizeObservabilityMessage(errorMessage) : null,
        collectionRunId,
      ]
    );

    await client.query('COMMIT');
    return {
      collectionRun: mapCollectionRunRow(colRes.rows[0]),
      snapshot: snapshotRow
        ? {
            id: Number(snapshotRow.id),
            snapshotUid: snapshotRow.snapshot_uid,
            runId: snapshotRow.run_id,
            providerId: Number(snapshotRow.provider_id),
            createdAt: new Date(snapshotRow.created_at).toISOString(),
          }
        : null,
      insertedMetrics,
      insertedTraces,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function listCollectionRunsForRun(runId, { pool = null } = {}) {
  const queryFn = getQueryFn(pool);
  const res = await queryFn(
    `SELECT c.*, p.provider_key
     FROM perf_telemetry_collection_runs c
     JOIN perf_observability_providers p ON p.id = c.provider_id
     WHERE c.run_id = $1
     ORDER BY c.created_at DESC, c.id DESC`,
    [runId]
  );
  return res.rows.map(mapCollectionRunRow);
}

async function getLatestSnapshotForRun(runId, { providerId = null, pool = null } = {}) {
  const queryFn = getQueryFn(pool);
  const params = [runId];
  let extra = '';
  if (providerId) {
    params.push(Number(providerId));
    extra = `AND s.provider_id = $${params.length}`;
  }
  const res = await queryFn(
    `SELECT s.*, p.provider_key, p.provider_type, p.site AS provider_site
     FROM perf_telemetry_snapshots s
     JOIN perf_observability_providers p ON p.id = s.provider_id
     WHERE s.run_id = $1 ${extra}
     ORDER BY s.created_at DESC, s.id DESC
     LIMIT 1`,
    params
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    id: Number(row.id),
    snapshotUid: row.snapshot_uid,
    collectionRunId: Number(row.collection_run_id),
    runId: row.run_id,
    providerId: Number(row.provider_id),
    providerKey: row.provider_key,
    providerType: row.provider_type,
    providerSite: row.provider_site,
    mappingId: row.mapping_id ? Number(row.mapping_id) : null,
    applicationId: row.application_id,
    environmentId: row.environment_id || null,
    windowStart: new Date(row.window_start).toISOString(),
    windowEnd: new Date(row.window_end).toISOString(),
    executionWindows: row.execution_windows_json || {},
    summary: row.summary_json || {},
    bottleneckIndicators: row.bottleneck_indicators_json || [],
    coverage: row.coverage_json || {},
    correlation: row.correlation_json || {},
    createdAt: new Date(row.created_at).toISOString(),
  };
}

async function getMetricsForSnapshot(snapshotId, { domain = null, metricName = null, limit = 1000, offset = 0, pool = null } = {}) {
  const queryFn = getQueryFn(pool);
  const clauses = ['snapshot_id = $1'];
  const params = [Number(snapshotId)];
  if (domain) {
    params.push(String(domain).toLowerCase());
    clauses.push(`domain = $${params.length}`);
  }
  if (metricName) {
    params.push(String(metricName));
    clauses.push(`metric_name = $${params.length}`);
  }
  const where = clauses.join(' AND ');
  const countRes = await queryFn(`SELECT COUNT(*)::int AS total FROM perf_telemetry_metrics WHERE ${where}`, params);
  params.push(limit, offset);
  const rowsRes = await queryFn(
    `SELECT domain, metric_name AS "metricName", unit, aggregation,
            timestamp_utc AS "timestampUtc", value, availability,
            dimensions_json AS dimensions, dimensions_hash AS "dimensionsHash"
     FROM perf_telemetry_metrics
     WHERE ${where}
     ORDER BY timestamp_utc ASC, id ASC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return {
    total: countRes.rows[0]?.total || 0,
    metrics: rowsRes.rows.map((r) => ({
      ...r,
      timestampUtc: new Date(r.timestampUtc).toISOString(),
      value: r.value !== null && r.value !== undefined ? Number(r.value) : null,
    })),
  };
}

async function getTracesForSnapshot(snapshotId, { service = null, errorOnly = false, operation = null, limit = 100, offset = 0, pool = null } = {}) {
  const queryFn = getQueryFn(pool);
  const clauses = ['snapshot_id = $1'];
  const params = [Number(snapshotId)];
  if (service) {
    params.push(service);
    clauses.push(`service_name = $${params.length}`);
  }
  if (errorOnly) {
    clauses.push('is_error = TRUE');
  }
  if (operation) {
    params.push(operation);
    clauses.push(`operation_name = $${params.length}`);
  }
  const where = clauses.join(' AND ');
  const countRes = await queryFn(`SELECT COUNT(*)::int AS total FROM perf_telemetry_traces WHERE ${where}`, params);
  params.push(limit, offset);
  const rowsRes = await queryFn(
    `SELECT trace_id AS "traceId", span_id AS "spanId", parent_span_id AS "parentSpanId",
            service_name AS "serviceName", operation_name AS "operationName",
            resource_name AS "resourceName", start_timestamp_utc AS "startTimestampUtc",
            duration_ms AS "durationMs", status, is_error AS "isError",
            correlation_level AS "correlationLevel", provider_url AS "providerUrl",
            attributes_json AS attributes
     FROM perf_telemetry_traces
     WHERE ${where}
     ORDER BY start_timestamp_utc DESC, duration_ms DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return {
    total: countRes.rows[0]?.total || 0,
    traces: rowsRes.rows.map((r) => ({
      ...r,
      startTimestampUtc: new Date(r.startTimestampUtc).toISOString(),
      durationMs: Number(r.durationMs),
    })),
  };
}

async function queryHistoricalApplicationMetrics({
  applicationId,
  environmentId = null,
  domain = null,
  metricName = null,
  fromIso = null,
  toIso = null,
  limit = 500,
  offset = 0,
  pool = null,
}) {
  const queryFn = getQueryFn(pool);
  const clauses = ['application_id = $1'];
  const params = [applicationId];
  if (environmentId) {
    params.push(environmentId);
    clauses.push(`environment_id = $${params.length}`);
  }
  if (domain) {
    params.push(domain);
    clauses.push(`domain = $${params.length}`);
  }
  if (metricName) {
    params.push(metricName);
    clauses.push(`metric_name = $${params.length}`);
  }
  if (fromIso) {
    params.push(fromIso);
    clauses.push(`timestamp_utc >= $${params.length}::timestamptz`);
  }
  if (toIso) {
    params.push(toIso);
    clauses.push(`timestamp_utc <= $${params.length}::timestamptz`);
  }
  const where = clauses.join(' AND ');
  const countRes = await queryFn(`SELECT COUNT(*)::int AS total FROM perf_telemetry_metrics WHERE ${where}`, params);
  params.push(limit, offset);
  const rowsRes = await queryFn(
    `SELECT run_id AS "runId", domain, metric_name AS "metricName", unit, aggregation,
            timestamp_utc AS "timestampUtc", value, availability, dimensions_json AS dimensions
     FROM perf_telemetry_metrics
     WHERE ${where}
     ORDER BY timestamp_utc DESC, id DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return {
    total: countRes.rows[0]?.total || 0,
    metrics: rowsRes.rows.map((r) => ({
      ...r,
      timestampUtc: new Date(r.timestampUtc).toISOString(),
      value: r.value !== null && r.value !== undefined ? Number(r.value) : null,
    })),
  };
}

async function listHistoricalSnapshotsForApplication({
  applicationId,
  environmentId = null,
  limit = 20,
  pool = null,
}) {
  const queryFn = getQueryFn(pool);
  const clauses = ['s.application_id = $1'];
  const params = [applicationId];
  if (environmentId) {
    params.push(environmentId);
    clauses.push(`s.environment_id = $${params.length}`);
  }
  params.push(limit);
  const res = await queryFn(
    `SELECT s.id, s.snapshot_uid AS "snapshotUid", s.run_id AS "runId",
            s.application_id AS "applicationId", s.environment_id AS "environmentId",
            s.window_start AS "windowStart", s.window_end AS "windowEnd",
            s.summary_json AS summary, s.coverage_json AS coverage,
            s.correlation_json AS correlation, s.bottleneck_indicators_json AS "bottleneckIndicators",
            s.created_at AS "createdAt", p.provider_key AS "providerKey"
     FROM perf_telemetry_snapshots s
     JOIN perf_observability_providers p ON p.id = s.provider_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY s.created_at DESC
     LIMIT $${params.length}`,
    params
  );
  return res.rows.map((r) => ({
    ...r,
    id: Number(r.id),
    windowStart: new Date(r.windowStart).toISOString(),
    windowEnd: new Date(r.windowEnd).toISOString(),
    createdAt: new Date(r.createdAt).toISOString(),
  }));
}

async function reconcileInterruptedCollections({ pool = null } = {}) {
  const queryFn = getQueryFn(pool);
  try {
    const res = await queryFn(
      `UPDATE perf_telemetry_collection_runs
       SET status = 'FAILED',
           error_message = 'Collection interrupted by backend restart',
           completed_at = NOW()
       WHERE status IN ('PENDING', 'RUNNING')
       RETURNING collection_uid`
    );
    return res.rows.map((r) => r.collection_uid);
  } catch (err) {
    if (err.code === '42P01') return [];
    throw err;
  }
}

module.exports = {
  encryptProviderCredentials,
  resolveProviderCredentials,
  summarizeCredentialState,
  listProviders,
  getProvider,
  getProviderWithSecretsInternal,
  createProvider,
  updateProvider,
  updateProviderHealth,
  archiveProvider,
  listMappings,
  getMappingRowByIdOrKey,
  createMapping,
  updateMapping,
  deleteMapping,
  claimCollectionRun,
  finalizeCollectionAndPersistSnapshot,
  listCollectionRunsForRun,
  getLatestSnapshotForRun,
  getMetricsForSnapshot,
  getTracesForSnapshot,
  queryHistoricalApplicationMetrics,
  listHistoricalSnapshotsForApplication,
  reconcileInterruptedCollections,
};
