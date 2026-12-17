/**
 * Durable PostgreSQL Repository for Versioned Workload Definitions, Stages, Journeys & Datasets (P4.1)
 *
 * Versioning Guarantee:
 *   - Workload versions are immutable at BOTH the application layer and the PostgreSQL trigger layer.
 *   - Updating a workload creates version_number = MAX(version_number) + 1 inside a single transaction
 *     protected by a per-workload advisory transaction lock (`hashtext(workload_key)`), flipping
 *     `is_latest = FALSE` on the prior version while leaving all historical rows and stages untouched.
 *   - Historical runs referencing a workload version are protected via `ON DELETE RESTRICT`.
 */

const db = require('../db/pool');
const { NotFoundError, ConflictError } = require('../utils/errors');
const { createWorkloadDefinition } = require('../workload/workloadDefinition');
const { validateAndNormalizeJourney } = require('../workload/journeyDefinition');
const { recordAuditEventAsync } = require('./auditRepository');

function runTxWithPool(pool, fn) {
  if (!pool) return db.withTransaction(fn);
  return (async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  })();
}

function mapStageRow(row) {
  return {
    id: Number(row.id),
    stageId: row.stage_key,
    name: row.name,
    executionOrder: Number(row.execution_order),
    durationSeconds: Number(row.duration_seconds),
    rampUpSeconds: Number(row.ramp_up_seconds),
    targetVus: row.target_vus !== null ? Number(row.target_vus) : null,
    targetRps: row.target_rps !== null ? Number(row.target_rps) : null,
    pacingMs: row.pacing_ms !== null ? Number(row.pacing_ms) : null,
    thinkTimeMs: row.think_time_ms !== null ? Number(row.think_time_ms) : null,
    metadata: row.metadata_json || {},
  };
}

function mapWorkloadRow(row, stages = []) {
  if (!row) return null;
  const durationSeconds = Number(row.duration_seconds);
  const warmUpSeconds = Number(row.warm_up_seconds || 0);
  const coolDownSeconds = Number(row.cool_down_seconds || 0);
  return {
    dbId: Number(row.id),
    id: row.workload_key,
    workloadId: row.workload_key,
    versionNumber: Number(row.version_number),
    isLatest: Boolean(row.is_latest),
    applicationId: row.application_id,
    environmentId: row.environment_id || null,
    name: row.name,
    description: row.description || '',
    pattern: row.pattern,
    loadModel: row.load_model,
    executionEngine: row.execution_engine,
    virtualUsers: row.virtual_users !== null ? Number(row.virtual_users) : null,
    targetRps: row.target_rps !== null ? Number(row.target_rps) : null,
    concurrencyLimit: row.concurrency_limit !== null ? Number(row.concurrency_limit) : null,
    rampUpSeconds: Number(row.ramp_up_seconds || 0),
    durationSeconds,
    warmUpSeconds,
    coolDownSeconds,
    totalExecutionDurationSeconds: durationSeconds + warmUpSeconds + coolDownSeconds,
    pacingMs: Number(row.pacing_ms || 0),
    thinkTimeMs: Number(row.think_time_ms || 0),
    stageExecutionMode: row.stage_execution_mode || 'sequential',
    stages: stages.map(mapStageRow),
    policyOverrides: row.policy_overrides_json || {},
    metadata: row.metadata_json || {},
    definitionHash: row.definition_hash,
    createdBy: row.created_by,
    isActive: Boolean(row.is_active),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

async function fetchStagesByDefinitionIds(queryFn, defIds) {
  const byDef = new Map();
  if (!defIds || defIds.length === 0) return byDef;
  const res = await queryFn(
    `SELECT * FROM perf_workload_stages
     WHERE workload_definition_id = ANY($1::bigint[])
     ORDER BY workload_definition_id ASC, execution_order ASC`,
    [defIds]
  );
  for (const row of res.rows) {
    const key = Number(row.workload_definition_id);
    if (!byDef.has(key)) byDef.set(key, []);
    byDef.get(key).push(row);
  }
  return byDef;
}

async function insertWorkloadAndStages(client, { definition, versionNumber, createdBy }) {
  const insRes = await client.query(
    `INSERT INTO perf_workload_definitions (
       workload_key, version_number, is_latest,
       application_id, environment_id,
       name, description, pattern, load_model, execution_engine,
       virtual_users, target_rps, concurrency_limit,
       ramp_up_seconds, duration_seconds, warm_up_seconds, cool_down_seconds,
       pacing_ms, think_time_ms, stage_execution_mode,
       policy_overrides_json, metadata_json, definition_hash, created_by
     )
     VALUES (
       $1, $2, TRUE,
       $3, $4,
       $5, $6, $7, $8, $9,
       $10, $11, $12,
       $13, $14, $15, $16,
       $17, $18, $19,
       $20::jsonb, $21::jsonb, $22, $23
     )
     RETURNING *`,
    [
      definition.workloadId,
      versionNumber,
      definition.applicationId,
      definition.environmentId || null,
      definition.name,
      definition.description || '',
      definition.pattern,
      definition.loadModel,
      definition.executionEngine,
      definition.virtualUsers,
      definition.targetRps,
      definition.concurrencyLimit,
      definition.rampUpSeconds,
      definition.durationSeconds,
      definition.warmUpSeconds,
      definition.coolDownSeconds,
      definition.pacingMs,
      definition.thinkTimeMs,
      definition.stageExecutionMode,
      JSON.stringify(definition.policyOverrides || {}),
      JSON.stringify({
        ...(definition.metadata || {}),
        journeyRefs: definition.journeyRefs || [],
        datasetRefs: definition.datasetRefs || [],
      }),
      definition.definitionHash,
      createdBy || 'dashboard-admin',
    ]
  );

  const defRow = insRes.rows[0];
  const stageRows = [];
  for (const st of definition.stages || []) {
    const stRes = await client.query(
      `INSERT INTO perf_workload_stages (
         workload_definition_id, stage_key, name, execution_order,
         duration_seconds, ramp_up_seconds, target_vus, target_rps,
         pacing_ms, think_time_ms, metadata_json
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
       RETURNING *`,
      [
        defRow.id,
        st.stageId,
        st.name,
        st.executionOrder,
        st.durationSeconds,
        st.rampUpSeconds,
        st.targetVus,
        st.targetRps,
        st.pacingMs,
        st.thinkTimeMs,
        JSON.stringify(st.metadata || {}),
      ]
    );
    stageRows.push(stRes.rows[0]);
  }

  return mapWorkloadRow(defRow, stageRows);
}

async function createWorkload(
  rawInput,
  {
    environmentPolicy = null,
    targetBaseUrl = null,
    isBuiltIn = false,
    createdBy = 'dashboard-admin',
    ip = '',
    correlationId = null,
    pool = null,
  } = {}
) {
  const { definition, effectivePolicy, warnings } = createWorkloadDefinition(rawInput, {
    environmentPolicy,
    targetBaseUrl,
    isBuiltIn,
    requireName: true,
    requireApplicationId: true,
  });

  let created;
  try {
    created = await runTxWithPool(pool, async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [definition.workloadId]);
      const existsRes = await client.query(
        `SELECT 1 FROM perf_workload_definitions WHERE workload_key = $1 LIMIT 1`,
        [definition.workloadId]
      );
      if (existsRes.rows.length > 0) {
        throw new ConflictError(
          `Workload '${definition.workloadId}' already exists; use PUT /api/workloads/${definition.workloadId} or POST /versions to create a new version`
        );
      }
      return insertWorkloadAndStages(client, {
        definition,
        versionNumber: 1,
        createdBy,
      });
    });
  } catch (err) {
    if (err.code === '23505') {
      throw new ConflictError(`Workload '${definition.workloadId}' already exists`);
    }
    throw err;
  }

  await recordAuditEventAsync({
    action: 'CREATE_WORKLOAD',
    actor: createdBy,
    entityType: 'workload',
    entityId: created.workloadId,
    outcome: 'created',
    ip,
    correlationId,
    metadata: {
      workloadId: created.workloadId,
      versionNumber: created.versionNumber,
      applicationId: created.applicationId,
      environmentId: created.environmentId,
      pattern: created.pattern,
      loadModel: created.loadModel,
      definitionHash: created.definitionHash,
    },
    pool,
  });

  return { workload: created, effectivePolicy, warnings };
}

async function createNewWorkloadVersion(
  workloadKey,
  rawInput,
  {
    environmentPolicy = null,
    targetBaseUrl = null,
    isBuiltIn = false,
    createdBy = 'dashboard-admin',
    ip = '',
    correlationId = null,
    pool = null,
  } = {}
) {
  const existing = await getWorkloadByKey(workloadKey, { pool });
  const mergedInput = {
    ...rawInput,
    workloadId: workloadKey,
    applicationId: rawInput.applicationId || existing.applicationId,
    environmentId:
      rawInput.environmentId !== undefined ? rawInput.environmentId : existing.environmentId,
    name: rawInput.name || existing.name,
  };

  const { definition, effectivePolicy, warnings } = createWorkloadDefinition(mergedInput, {
    environmentPolicy,
    targetBaseUrl,
    isBuiltIn,
    requireName: true,
    requireApplicationId: true,
  });

  const created = await runTxWithPool(pool, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [workloadKey]);

    const verRes = await client.query(
      `SELECT COALESCE(MAX(version_number), 0)::int AS max_ver
       FROM perf_workload_definitions
       WHERE workload_key = $1`,
      [workloadKey]
    );
    const maxVer = verRes.rows[0]?.max_ver || 0;
    if (maxVer === 0) {
      throw new NotFoundError(`Workload '${workloadKey}' not found`);
    }

    // Flip is_latest on prior versions without modifying any workload spec column
    await client.query(
      `UPDATE perf_workload_definitions
       SET is_latest = FALSE
       WHERE workload_key = $1 AND is_latest = TRUE`,
      [workloadKey]
    );

    return insertWorkloadAndStages(client, {
      definition,
      versionNumber: maxVer + 1,
      createdBy,
    });
  });

  await recordAuditEventAsync({
    action: 'CREATE_WORKLOAD_VERSION',
    actor: createdBy,
    entityType: 'workload',
    entityId: created.workloadId,
    outcome: 'created',
    ip,
    correlationId,
    metadata: {
      workloadId: created.workloadId,
      versionNumber: created.versionNumber,
      applicationId: created.applicationId,
      environmentId: created.environmentId,
      pattern: created.pattern,
      loadModel: created.loadModel,
      definitionHash: created.definitionHash,
    },
    pool,
  });

  return { workload: created, effectivePolicy, warnings };
}

async function listWorkloads(
  { applicationId = null, environmentId = null, pattern = null, loadModel = null, includeDeleted = false, pool = null } = {}
) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const conds = ['is_latest = TRUE'];
  if (!includeDeleted) conds.push('deleted_at IS NULL');
  const vals = [];

  if (applicationId) {
    vals.push(applicationId);
    conds.push(`application_id = $${vals.length}`);
  }
  if (environmentId) {
    vals.push(environmentId);
    conds.push(`environment_id = $${vals.length}`);
  }
  if (pattern) {
    vals.push(String(pattern).toLowerCase());
    conds.push(`pattern = $${vals.length}`);
  }
  if (loadModel) {
    vals.push(String(loadModel).toLowerCase());
    conds.push(`load_model = $${vals.length}`);
  }

  const res = await queryFn(
    `SELECT * FROM perf_workload_definitions
     WHERE ${conds.join(' AND ')}
     ORDER BY created_at DESC, id DESC`,
    vals
  );
  if (res.rows.length === 0) return [];
  const stagesByDef = await fetchStagesByDefinitionIds(
    queryFn,
    res.rows.map((r) => Number(r.id))
  );
  return res.rows.map((r) => mapWorkloadRow(r, stagesByDef.get(Number(r.id)) || []));
}

async function getWorkloadByKey(
  workloadKey,
  { version = null, includeDeleted = false, pool = null } = {}
) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const deletedClause = includeDeleted ? '' : 'AND deleted_at IS NULL';
  let res;
  if (version !== null && version !== undefined && version !== '') {
    res = await queryFn(
      `SELECT * FROM perf_workload_definitions
       WHERE workload_key = $1 AND version_number = $2 ${deletedClause}
       LIMIT 1`,
      [workloadKey, Number.parseInt(version, 10)]
    );
  } else {
    res = await queryFn(
      `SELECT * FROM perf_workload_definitions
       WHERE workload_key = $1 AND is_latest = TRUE ${deletedClause}
       LIMIT 1`,
      [workloadKey]
    );
  }
  if (res.rows.length === 0) {
    throw new NotFoundError(
      version ? `Workload '${workloadKey}' version ${version} not found` : `Workload '${workloadKey}' not found`
    );
  }
  const row = res.rows[0];
  const stagesByDef = await fetchStagesByDefinitionIds(queryFn, [Number(row.id)]);
  return mapWorkloadRow(row, stagesByDef.get(Number(row.id)) || []);
}

async function listWorkloadVersions(workloadKey, { pool = null } = {}) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const res = await queryFn(
    `SELECT * FROM perf_workload_definitions
     WHERE workload_key = $1
     ORDER BY version_number DESC`,
    [workloadKey]
  );
  if (res.rows.length === 0) {
    throw new NotFoundError(`Workload '${workloadKey}' not found`);
  }
  const stagesByDef = await fetchStagesByDefinitionIds(
    queryFn,
    res.rows.map((r) => Number(r.id))
  );
  return res.rows.map((r) => mapWorkloadRow(r, stagesByDef.get(Number(r.id)) || []));
}

async function softDeleteWorkload(
  workloadKey,
  { actor = 'dashboard-admin', ip = '', correlationId = null, pool = null } = {}
) {
  const existing = await getWorkloadByKey(workloadKey, { pool });
  await runTxWithPool(pool, async (client) => {
    await client.query(
      `UPDATE perf_workload_definitions
       SET is_active = FALSE, deleted_at = NOW()
       WHERE workload_key = $1 AND deleted_at IS NULL`,
      [workloadKey]
    );
  });

  await recordAuditEventAsync({
    action: 'DELETE_WORKLOAD',
    actor,
    entityType: 'workload',
    entityId: workloadKey,
    outcome: 'soft_deleted',
    ip,
    correlationId,
    metadata: { workloadId: workloadKey, latestVersion: existing.versionNumber },
    pool,
  });

  return existing;
}

async function createJourney(rawInput, { pool = null } = {}) {
  const normalized = validateAndNormalizeJourney(rawInput);
  return runTxWithPool(pool, async (client) => {
    const jRes = await client.query(
      `INSERT INTO perf_journeys
         (journey_key, version_number, is_latest, application_id, environment_id, name, description, weight, metadata_json)
       VALUES ($1, 1, TRUE, $2, $3, $4, $5, $6, $7::jsonb)
       RETURNING *`,
      [
        normalized.journeyKey,
        normalized.applicationId,
        normalized.environmentId || null,
        normalized.name,
        normalized.description,
        normalized.weight,
        JSON.stringify(normalized.metadata || {}),
      ]
    );
    const journey = jRes.rows[0];
    const stepRows = [];
    for (const st of normalized.steps) {
      const sRes = await client.query(
        `INSERT INTO perf_journey_steps
           (journey_id, step_key, name, execution_order, step_type, http_method, request_path,
            headers_json, payload_template_json, think_time_ms, assertions_json, extractors_json)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11::jsonb,$12::jsonb)
         RETURNING *`,
        [
          journey.id,
          st.stepKey,
          st.name,
          st.executionOrder,
          st.stepType,
          st.httpMethod,
          st.requestPath,
          JSON.stringify(st.headers || {}),
          st.payloadTemplate ? JSON.stringify(st.payloadTemplate) : null,
          st.thinkTimeMs,
          JSON.stringify(st.assertions || []),
          JSON.stringify(st.extractors || []),
        ]
      );
      stepRows.push(sRes.rows[0]);
    }
    return {
      dbId: Number(journey.id),
      journeyKey: journey.journey_key,
      versionNumber: Number(journey.version_number),
      applicationId: journey.application_id,
      environmentId: journey.environment_id,
      name: journey.name,
      weight: Number(journey.weight),
      steps: stepRows.map((s) => ({
        stepKey: s.step_key,
        name: s.name,
        executionOrder: Number(s.execution_order),
        stepType: s.step_type,
        httpMethod: s.http_method,
        requestPath: s.request_path,
      })),
    };
  });
}

async function createDataset(rawInput, { pool = null } = {}) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const res = await queryFn(
    `INSERT INTO perf_datasets
       (dataset_key, version_number, application_id, environment_id, name, description,
        format, storage_path, sharing_mode, recycle_on_eof, row_count, columns_json, checksum_sha256)
     VALUES ($1, 1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)
     RETURNING *`,
    [
      rawInput.datasetKey,
      rawInput.applicationId,
      rawInput.environmentId || null,
      rawInput.name,
      rawInput.description || '',
      rawInput.format || 'csv',
      rawInput.storagePath,
      rawInput.sharingMode || 'shared',
      rawInput.recycleOnEof !== false,
      rawInput.rowCount ?? null,
      JSON.stringify(rawInput.columns || []),
      rawInput.checksumSha256 || null,
    ]
  );
  const row = res.rows[0];
  return {
    dbId: Number(row.id),
    datasetKey: row.dataset_key,
    versionNumber: Number(row.version_number),
    applicationId: row.application_id,
    environmentId: row.environment_id,
    name: row.name,
    format: row.format,
    storagePath: row.storage_path,
    sharingMode: row.sharing_mode,
  };
}

module.exports = {
  createWorkload,
  createNewWorkloadVersion,
  listWorkloads,
  getWorkloadByKey,
  listWorkloadVersions,
  softDeleteWorkload,
  createJourney,
  createDataset,
};
