/**
 * PEDP Durable Journey Repository (P4.2)
 *
 * PostgreSQL-backed persistence for immutable versioned user journeys and their
 * ordered steps (`perf_journeys`, `perf_journey_steps`).
 *
 * Concurrency & Immutability Guarantees:
 *   - Uses `pg_advisory_xact_lock(hashtext('jrn:' || journey_key))` during version creation.
 *   - Previous versions are never overwritten; updates always create version_number + 1.
 *   - PostgreSQL BEFORE UPDATE triggers enforce immutability at the database layer.
 *   - Soft deletion preserves historical versions referenced by completed runs.
 */

const db = require('../db/pool');
const { ConflictError, NotFoundError, ValidationError } = require('../utils/errors');
const { validateAndNormalizeJourney } = require('../workload/journeyDefinition');
const { recordAuditEventAsync } = require('./auditRepository');

async function runTxWithPool(pool, fn) {
  if (!pool) return db.withTransaction(fn);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const res = await fn(client);
    await client.query('COMMIT');
    return res;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function mapStepRow(row) {
  return {
    id: Number(row.id),
    stepKey: row.step_key,
    name: row.name,
    executionOrder: Number(row.execution_order),
    stepType: row.step_type,
    httpMethod: row.http_method || null,
    requestPath: row.request_path || null,
    queryParams: row.query_params_json || {},
    headers: row.headers_json || {},
    payloadTemplate: row.payload_template_json ?? null,
    expectedStatusCodes: Array.isArray(row.expected_status_codes_json)
      ? row.expected_status_codes_json.map(Number)
      : [200],
    timeoutMs: row.timeout_ms !== null && row.timeout_ms !== undefined ? Number(row.timeout_ms) : 15000,
    thinkTimeMs: row.think_time_ms !== null && row.think_time_ms !== undefined ? Number(row.think_time_ms) : null,
    assertions: Array.isArray(row.assertions_json) ? row.assertions_json : [],
    extractors: Array.isArray(row.extractors_json) ? row.extractors_json : [],
  };
}

function mapJourneyRow(row, steps = []) {
  return {
    dbId: Number(row.id),
    journeyId: row.journey_key,
    journeyKey: row.journey_key,
    versionNumber: Number(row.version_number),
    isLatest: Boolean(row.is_latest),
    applicationId: row.application_id,
    environmentId: row.environment_id || null,
    name: row.name,
    description: row.description || '',
    weight: Number(row.weight),
    definitionHash: row.definition_hash || null,
    createdBy: row.created_by || 'dashboard-admin',
    metadata: row.metadata_json || {},
    isActive: Boolean(row.is_active),
    deletedAt: row.deleted_at ? new Date(row.deleted_at).toISOString() : null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    steps,
  };
}

async function fetchStepsByJourneyIds(queryFn, journeyIds) {
  if (!journeyIds || journeyIds.length === 0) return new Map();
  const res = await queryFn(
    `SELECT * FROM perf_journey_steps
     WHERE journey_id = ANY($1::bigint[])
     ORDER BY journey_id ASC, execution_order ASC`,
    [journeyIds]
  );
  const grouped = new Map();
  for (const row of res.rows) {
    const jId = Number(row.journey_id);
    if (!grouped.has(jId)) grouped.set(jId, []);
    grouped.get(jId).push(mapStepRow(row));
  }
  return grouped;
}

async function insertSteps(client, journeyDbId, steps) {
  const inserted = [];
  for (const st of steps) {
    const sRes = await client.query(
      `INSERT INTO perf_journey_steps (
         journey_id, step_key, name, execution_order, step_type,
         http_method, request_path, query_params_json, headers_json,
         payload_template_json, expected_status_codes_json, timeout_ms,
         think_time_ms, assertions_json, extractors_json
       )
       VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8::jsonb, $9::jsonb,
         $10::jsonb, $11::jsonb, $12,
         $13, $14::jsonb, $15::jsonb
       )
       RETURNING *`,
      [
        journeyDbId,
        st.stepKey,
        st.name,
        st.executionOrder,
        st.stepType,
        st.httpMethod,
        st.requestPath,
        JSON.stringify(st.queryParams || {}),
        JSON.stringify(st.headers || {}),
        st.payloadTemplate !== null && st.payloadTemplate !== undefined
          ? JSON.stringify(st.payloadTemplate)
          : null,
        JSON.stringify(st.expectedStatusCodes || [200]),
        st.timeoutMs ?? 15000,
        st.thinkTimeMs,
        JSON.stringify(st.assertions || []),
        JSON.stringify(st.extractors || []),
      ]
    );
    inserted.push(mapStepRow(sRes.rows[0]));
  }
  return inserted;
}

async function createJourney(
  rawInput,
  { actor = 'dashboard-admin', ip = '', correlationId = null, pool = null } = {}
) {
  const normalized = validateAndNormalizeJourney(rawInput);
  if (!normalized.applicationId) {
    throw new ValidationError('applicationId is required when creating a durable journey');
  }

  let created;
  try {
    created = await runTxWithPool(pool, async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`jrn:${normalized.journeyKey}`]);

      const existing = await client.query(
        `SELECT id FROM perf_journeys WHERE journey_key = $1 LIMIT 1`,
        [normalized.journeyKey]
      );
      if (existing.rows.length > 0) {
        throw new ConflictError(
          `Journey '${normalized.journeyKey}' already exists. Use PUT /api/journeys/${normalized.journeyKey} or POST /api/journeys/${normalized.journeyKey}/versions to create a new version.`
        );
      }

      const jRes = await client.query(
        `INSERT INTO perf_journeys (
           journey_key, version_number, is_latest, application_id, environment_id,
           name, description, weight, metadata_json, definition_hash, created_by
         )
         VALUES ($1, 1, TRUE, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)
         RETURNING *`,
        [
          normalized.journeyKey,
          normalized.applicationId,
          normalized.environmentId || null,
          normalized.name,
          normalized.description,
          normalized.weight,
          JSON.stringify(normalized.metadata || {}),
          normalized.definitionHash,
          actor,
        ]
      );
      const row = jRes.rows[0];
      const steps = await insertSteps(client, Number(row.id), normalized.steps);
      return mapJourneyRow(row, steps);
    });
  } catch (err) {
    if (err.code === '23505') {
      throw new ConflictError(`Journey '${normalized.journeyKey}' already exists`);
    }
    if (err.code === '23503') {
      throw new ValidationError(
        `Referenced application '${normalized.applicationId}' or environment '${normalized.environmentId || ''}' does not exist`
      );
    }
    throw err;
  }

  await recordAuditEventAsync({
    action: 'CREATE_JOURNEY',
    actor,
    entityType: 'journey',
    entityId: created.journeyKey,
    outcome: 'created',
    ip,
    correlationId,
    metadata: {
      journeyId: created.journeyKey,
      versionNumber: 1,
      applicationId: created.applicationId,
      environmentId: created.environmentId,
      stepCount: created.steps.length,
      definitionHash: created.definitionHash,
    },
    pool,
  });

  return created;
}

async function createNewJourneyVersion(
  journeyKey,
  rawInput,
  { actor = 'dashboard-admin', ip = '', correlationId = null, pool = null } = {}
) {
  let created;
  try {
    created = await runTxWithPool(pool, async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`jrn:${journeyKey}`]);

      const latestRes = await client.query(
        `SELECT * FROM perf_journeys
         WHERE journey_key = $1 AND deleted_at IS NULL
         ORDER BY version_number DESC
         LIMIT 1`,
        [journeyKey]
      );
      if (latestRes.rows.length === 0) {
        throw new NotFoundError(`Journey '${journeyKey}' not found`);
      }
      const prev = latestRes.rows[0];

      const mergedInput = {
        journeyKey,
        applicationId: rawInput.applicationId ?? prev.application_id,
        environmentId: rawInput.environmentId !== undefined ? rawInput.environmentId : prev.environment_id,
        name: rawInput.name ?? prev.name,
        description: rawInput.description !== undefined ? rawInput.description : prev.description,
        weight: rawInput.weight !== undefined ? rawInput.weight : prev.weight,
        metadata: rawInput.metadata !== undefined ? rawInput.metadata : prev.metadata_json,
        steps: rawInput.steps,
      };

      const normalized = validateAndNormalizeJourney(mergedInput);
      const nextVersion = Number(prev.version_number) + 1;

      await client.query(
        `UPDATE perf_journeys
         SET is_latest = FALSE
         WHERE journey_key = $1 AND is_latest = TRUE`,
        [journeyKey]
      );

      const jRes = await client.query(
        `INSERT INTO perf_journeys (
           journey_key, version_number, is_latest, application_id, environment_id,
           name, description, weight, metadata_json, definition_hash, created_by
         )
         VALUES ($1, $2, TRUE, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)
         RETURNING *`,
        [
          journeyKey,
          nextVersion,
          normalized.applicationId,
          normalized.environmentId || null,
          normalized.name,
          normalized.description,
          normalized.weight,
          JSON.stringify(normalized.metadata || {}),
          normalized.definitionHash,
          actor,
        ]
      );
      const row = jRes.rows[0];
      const steps = await insertSteps(client, Number(row.id), normalized.steps);
      return mapJourneyRow(row, steps);
    });
  } catch (err) {
    if (err.code === '23505') {
      throw new ConflictError(`Concurrent version conflict for journey '${journeyKey}'`);
    }
    throw err;
  }

  await recordAuditEventAsync({
    action: 'CREATE_JOURNEY_VERSION',
    actor,
    entityType: 'journey',
    entityId: created.journeyKey,
    outcome: 'created',
    ip,
    correlationId,
    metadata: {
      journeyId: created.journeyKey,
      versionNumber: created.versionNumber,
      stepCount: created.steps.length,
      definitionHash: created.definitionHash,
    },
    pool,
  });

  return created;
}

async function listJourneys(
  { applicationId = null, environmentId = null, includeDeleted = false } = {},
  { pool = null } = {}
) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const conditions = ['is_latest = TRUE'];
  const params = [];
  if (!includeDeleted) conditions.push('deleted_at IS NULL');
  if (applicationId) {
    params.push(applicationId);
    conditions.push(`application_id = $${params.length}`);
  }
  if (environmentId) {
    params.push(environmentId);
    conditions.push(`environment_id = $${params.length}`);
  }

  const res = await queryFn(
    `SELECT * FROM perf_journeys
     WHERE ${conditions.join(' AND ')}
     ORDER BY updated_at DESC, id DESC`,
    params
  );
  const stepsById = await fetchStepsByJourneyIds(
    queryFn,
    res.rows.map((r) => Number(r.id))
  );
  return res.rows.map((r) => mapJourneyRow(r, stepsById.get(Number(r.id)) || []));
}

async function getJourneyByKey(
  journeyKey,
  { version = null, includeDeleted = false, pool = null } = {}
) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const deletedClause = includeDeleted ? '' : 'AND deleted_at IS NULL';
  let res;
  if (version !== null && version !== undefined && version !== '') {
    const vNum = Number.parseInt(version, 10);
    if (!Number.isInteger(vNum) || vNum < 1) {
      throw new ValidationError('version must be a positive integer');
    }
    res = await queryFn(
      `SELECT * FROM perf_journeys
       WHERE journey_key = $1 AND version_number = $2
       LIMIT 1`,
      [journeyKey, vNum]
    );
  } else {
    res = await queryFn(
      `SELECT * FROM perf_journeys
       WHERE journey_key = $1 AND is_latest = TRUE ${deletedClause}
       LIMIT 1`,
      [journeyKey]
    );
  }

  if (res.rows.length === 0) {
    throw new NotFoundError(
      version ? `Journey '${journeyKey}' version ${version} not found` : `Journey '${journeyKey}' not found`
    );
  }
  const row = res.rows[0];
  const stepsById = await fetchStepsByJourneyIds(queryFn, [Number(row.id)]);
  return mapJourneyRow(row, stepsById.get(Number(row.id)) || []);
}

async function listJourneyVersions(journeyKey, { pool = null } = {}) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const res = await queryFn(
    `SELECT * FROM perf_journeys
     WHERE journey_key = $1
     ORDER BY version_number DESC`,
    [journeyKey]
  );
  if (res.rows.length === 0) {
    throw new NotFoundError(`Journey '${journeyKey}' not found`);
  }
  const stepsById = await fetchStepsByJourneyIds(
    queryFn,
    res.rows.map((r) => Number(r.id))
  );
  return res.rows.map((r) => mapJourneyRow(r, stepsById.get(Number(r.id)) || []));
}

async function softDeleteJourney(
  journeyKey,
  { actor = 'dashboard-admin', ip = '', correlationId = null, pool = null } = {}
) {
  const existing = await getJourneyByKey(journeyKey, { pool });
  await runTxWithPool(pool, async (client) => {
    await client.query(
      `UPDATE perf_journeys
       SET is_active = FALSE, deleted_at = NOW()
       WHERE journey_key = $1 AND deleted_at IS NULL`,
      [journeyKey]
    );
  });

  await recordAuditEventAsync({
    action: 'DELETE_JOURNEY',
    actor,
    entityType: 'journey',
    entityId: journeyKey,
    outcome: 'soft_deleted',
    ip,
    correlationId,
    metadata: { journeyId: journeyKey, latestVersion: existing.versionNumber },
    pool,
  });

  return existing;
}

module.exports = {
  createJourney,
  createNewJourneyVersion,
  listJourneys,
  getJourneyByKey,
  listJourneyVersions,
  softDeleteJourney,
};
