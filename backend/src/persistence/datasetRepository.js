/**
 * PEDP Durable Dataset Repository (P4.2)
 *
 * Stores dataset metadata, checksums, allocation mode, and exhaustion policy
 * in PostgreSQL (`perf_datasets`), while CSV bytes live exclusively in
 * controlled artifact storage (`PEDP_DATASET_STORAGE_DIR`).
 *
 * Never exposes local filesystem paths to API clients.
 */

const db = require('../db/pool');
const { ConflictError, NotFoundError, ValidationError } = require('../utils/errors');
const {
  getDatasetLimits,
  validateCsvDatasetContent,
  validateDatasetMetadata,
  writeControlledDatasetFile,
  verifyControlledDatasetFile,
} = require('../workload/datasetManager');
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

/**
 * Public API shape: intentionally omits `storage_path` so local filesystem paths are never exposed.
 */
function mapDatasetRowPublic(row) {
  return {
    dbId: Number(row.id),
    datasetId: row.dataset_key,
    datasetKey: row.dataset_key,
    versionNumber: Number(row.version_number),
    applicationId: row.application_id,
    environmentId: row.environment_id || null,
    name: row.name,
    description: row.description || '',
    format: row.format,
    allocationMode: row.allocation_mode || 'sequential',
    exhaustionPolicy: row.exhaustion_policy || (row.recycle_on_eof ? 'recycle' : 'stop_thread'),
    sharingMode: row.sharing_mode,
    recycleOnEof: Boolean(row.recycle_on_eof),
    rowCount: row.row_count !== null && row.row_count !== undefined ? Number(row.row_count) : 0,
    columns: Array.isArray(row.columns_json) ? row.columns_json : [],
    fileSizeBytes: row.file_size_bytes !== null && row.file_size_bytes !== undefined ? Number(row.file_size_bytes) : 0,
    encoding: row.encoding || 'utf-8',
    checksumSha256: row.checksum_sha256 || null,
    createdBy: row.created_by || 'dashboard-admin',
    isActive: Boolean(row.is_active),
    deletedAt: row.deleted_at ? new Date(row.deleted_at).toISOString() : null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

/**
 * Internal shape including `storageKey` (safe filename inside controlled storage) for compiler/verifier only.
 */
function mapDatasetRowInternal(row) {
  return {
    ...mapDatasetRowPublic(row),
    storageKey: row.storage_path,
  };
}

async function createDataset(
  rawInput,
  { actor = 'dashboard-admin', ip = '', correlationId = null, pool = null, limits = getDatasetLimits() } = {}
) {
  const meta = validateDatasetMetadata(rawInput);
  if (!meta.applicationId) {
    throw new ValidationError('applicationId is required when uploading a dataset');
  }

  const content = rawInput.content ?? rawInput.csvContent ?? '';
  const validation = validateCsvDatasetContent(content, { limits });
  if (!validation.valid) {
    throw new ValidationError('Invalid CSV dataset', validation.errors);
  }

  let created;
  try {
    created = await runTxWithPool(pool, async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`ds:${meta.datasetKey}`]);

      const prevRes = await client.query(
        `SELECT MAX(version_number)::int AS max_ver FROM perf_datasets WHERE dataset_key = $1`,
        [meta.datasetKey]
      );
      const nextVersion = (prevRes.rows[0]?.max_ver || 0) + 1;

      const { storageKey } = writeControlledDatasetFile(
        meta.datasetKey,
        nextVersion,
        validation.buffer,
        { limits }
      );

      const res = await client.query(
        `INSERT INTO perf_datasets (
           dataset_key, version_number, application_id, environment_id,
           name, description, format, storage_path, sharing_mode, recycle_on_eof,
           allocation_mode, exhaustion_policy, row_count, columns_json,
           file_size_bytes, encoding, checksum_sha256, created_by
         )
         VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8, $9, $10,
           $11, $12, $13, $14::jsonb,
           $15, 'utf-8', $16, $17
         )
         RETURNING *`,
        [
          meta.datasetKey,
          nextVersion,
          meta.applicationId,
          meta.environmentId || null,
          meta.name,
          meta.description,
          meta.format,
          storageKey,
          meta.sharingMode,
          meta.recycleOnEof,
          meta.allocationMode,
          meta.exhaustionPolicy,
          validation.rowCount,
          JSON.stringify(validation.columns),
          validation.fileSizeBytes,
          validation.checksumSha256,
          actor,
        ]
      );
      return mapDatasetRowPublic(res.rows[0]);
    });
  } catch (err) {
    if (err.code === '23505') {
      throw new ConflictError(`Dataset '${meta.datasetKey}' version conflict`);
    }
    if (err.code === '23503') {
      throw new ValidationError(
        `Referenced application '${meta.applicationId}' or environment '${meta.environmentId || ''}' does not exist`
      );
    }
    throw err;
  }

  // Audit metadata only — NEVER log dataset row contents or local paths
  await recordAuditEventAsync({
    action: 'UPLOAD_DATASET',
    actor,
    entityType: 'dataset',
    entityId: created.datasetKey,
    outcome: 'created',
    ip,
    correlationId,
    metadata: {
      datasetId: created.datasetKey,
      versionNumber: created.versionNumber,
      applicationId: created.applicationId,
      environmentId: created.environmentId,
      rowCount: created.rowCount,
      columnCount: created.columns.length,
      allocationMode: created.allocationMode,
      exhaustionPolicy: created.exhaustionPolicy,
      checksumSha256: created.checksumSha256,
    },
    pool,
  });

  return created;
}

async function listDatasets(
  { applicationId = null, environmentId = null, includeDeleted = false } = {},
  { pool = null } = {}
) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const conditions = [];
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
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const res = await queryFn(
    `SELECT * FROM perf_datasets ${where} ORDER BY updated_at DESC, id DESC`,
    params
  );
  return res.rows.map(mapDatasetRowPublic);
}

async function getDatasetByKeyInternal(
  datasetKey,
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
      `SELECT * FROM perf_datasets WHERE dataset_key = $1 AND version_number = $2 LIMIT 1`,
      [datasetKey, vNum]
    );
  } else {
    res = await queryFn(
      `SELECT * FROM perf_datasets WHERE dataset_key = $1 ${deletedClause} ORDER BY version_number DESC LIMIT 1`,
      [datasetKey]
    );
  }
  if (res.rows.length === 0) {
    throw new NotFoundError(
      version ? `Dataset '${datasetKey}' version ${version} not found` : `Dataset '${datasetKey}' not found`
    );
  }
  return mapDatasetRowInternal(res.rows[0]);
}

async function getDatasetByKey(datasetKey, options = {}) {
  const internal = await getDatasetByKeyInternal(datasetKey, options);
  const { storageKey: _omitted, ...publicView } = internal;
  return publicView;
}

async function validateStoredDataset(
  datasetKey,
  { version = null, applicationId = null, environmentId = null, pool = null, limits = getDatasetLimits() } = {}
) {
  const internal = await getDatasetByKeyInternal(datasetKey, { version, pool });
  if (applicationId && internal.applicationId !== applicationId) {
    throw new ValidationError(
      `Dataset '${datasetKey}' belongs to application '${internal.applicationId}', not '${applicationId}'`
    );
  }
  if (environmentId && internal.environmentId && internal.environmentId !== environmentId) {
    throw new ValidationError(
      `Dataset '${datasetKey}' belongs to environment '${internal.environmentId}', not '${environmentId}'`
    );
  }

  const check = verifyControlledDatasetFile(internal, { limits });
  const { storageKey: _omitted, ...publicView } = internal;
  return {
    valid: check.valid,
    errors: check.errors,
    dataset: publicView,
    resolvedPath: check.resolvedPath, // internal callers only; controller strips this!
  };
}

async function softDeleteDataset(
  datasetKey,
  { actor = 'dashboard-admin', ip = '', correlationId = null, pool = null } = {}
) {
  const existing = await getDatasetByKey(datasetKey, { pool });
  await runTxWithPool(pool, async (client) => {
    await client.query(
      `UPDATE perf_datasets
       SET is_active = FALSE, deleted_at = NOW()
       WHERE dataset_key = $1 AND deleted_at IS NULL`,
      [datasetKey]
    );
  });

  await recordAuditEventAsync({
    action: 'DELETE_DATASET',
    actor,
    entityType: 'dataset',
    entityId: datasetKey,
    outcome: 'soft_deleted',
    ip,
    correlationId,
    metadata: { datasetId: datasetKey, versionNumber: existing.versionNumber },
    pool,
  });

  return existing;
}

module.exports = {
  createDataset,
  listDatasets,
  getDatasetByKey,
  getDatasetByKeyInternal,
  validateStoredDataset,
  softDeleteDataset,
};
