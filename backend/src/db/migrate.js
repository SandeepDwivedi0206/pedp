/**
 * PEDP Versioned PostgreSQL Migration Runner (P3)
 *
 * Guarantees:
 *   1. Ordered, deterministic SQL migration execution from database/migrations/.
 *   2. Version + SHA-256 checksum tracking in perf_schema_migrations.
 *   3. PostgreSQL advisory lock prevents competing backend startups from racing DDL.
 *   4. Transactional execution per migration with automatic ROLLBACK on failure.
 *   5. Idempotent startup behavior & post-migration schema/index validation.
 *   6. Zero destructive modification of existing synthetic Billing tables (claims, payments).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./pool');

const MIGRATION_ADVISORY_LOCK_ID = 73910421;
const DEFAULT_MIGRATIONS_DIR =
  process.env.PEDP_MIGRATIONS_DIR || path.resolve(__dirname, '../../../database/migrations');

const REQUIRED_PERF_TABLES = [
  'perf_schema_migrations',
  'perf_applications',
  'perf_environments',
  'perf_application_credentials',
  'perf_runs',
  'perf_execution_queue',
  'perf_audit_events',
  'perf_sla_profiles',
  'perf_baselines',
  'perf_workload_definitions',
  'perf_workload_stages',
  'perf_journeys',
  'perf_journey_steps',
  'perf_datasets',
  'perf_observability_providers',
  'perf_observability_mappings',
  'perf_telemetry_collection_runs',
  'perf_telemetry_snapshots',
  'perf_telemetry_metrics',
  'perf_telemetry_traces',
  'perf_analysis_runs',
  'perf_analysis_baseline_comparisons',
  'perf_analysis_evidence',
  'perf_analysis_findings',
  'perf_analysis_hypotheses',
  'perf_analysis_recommendations',
  'perf_analysis_scores',
];

const REQUIRED_PERF_INDEXES = [
  'idx_perf_runs_status_created_at',
  'idx_perf_runs_app_env_scenario',
  'idx_perf_apps_active',
  'idx_perf_envs_app_active',
  'idx_perf_queue_fifo',
  'idx_perf_queue_active_leases',
  'idx_perf_audit_entity',
  'idx_perf_audit_created_at',
  'uq_perf_baselines_active_scope',
  'idx_perf_baselines_lookup',
  'idx_perf_sla_lookup',
  'uq_perf_workload_latest_active',
  'idx_perf_workload_app_env',
  'idx_perf_workload_stages_order',
  'idx_perf_journeys_app_env',
  'idx_perf_journey_steps_order',
  'idx_perf_datasets_app_env',
  'idx_perf_runs_workload_def',
  'idx_perf_runs_journey_id',
  'idx_perf_runs_dataset_id',
  'idx_perf_journeys_key_version_desc',
  'idx_perf_obs_providers_active',
  'idx_perf_obs_mappings_scope',
  'uq_perf_telemetry_active_claim',
  'idx_perf_tel_snapshots_run',
  'idx_perf_tel_metrics_run_domain_ts',
  'idx_perf_tel_traces_run_start',
  'uq_perf_analysis_active_claim',
  'idx_perf_analysis_runs_run_ver',
  'idx_perf_analysis_evidence_analysis',
  'idx_perf_analysis_findings_analysis',
  'idx_perf_analysis_hyp_analysis',
];

function computeChecksum(sqlText) {
  return crypto.createHash('sha256').update(String(sqlText).replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

function listMigrationFiles(migrationsDir = DEFAULT_MIGRATIONS_DIR) {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory not found: ${migrationsDir}`);
  }
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => /^\d+_[a-zA-Z0-9_-]+\.sql$/.test(f))
    .sort((a, b) => a.localeCompare(b, 'en'));

  return files.map((fileName) => {
    const version = fileName.split('_')[0];
    const fullPath = path.join(migrationsDir, fileName);
    const sql = fs.readFileSync(fullPath, 'utf8');
    return {
      version,
      name: fileName,
      fullPath,
      sql,
      checksum: computeChecksum(sql),
    };
  });
}

async function ensureMigrationsTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS perf_schema_migrations (
      version       VARCHAR(32) PRIMARY KEY,
      name          VARCHAR(255) NOT NULL,
      checksum      VARCHAR(64) NOT NULL,
      execution_ms  INTEGER NOT NULL DEFAULT 0,
      applied_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

async function validateSchema(pool = db.getPool()) {
  const tablesRes = await pool.query(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'perf_%'`
  );
  const existingTables = new Set(tablesRes.rows.map((r) => r.tablename));
  const missingTables = REQUIRED_PERF_TABLES.filter((t) => !existingTables.has(t));

  const idxRes = await pool.query(
    `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename LIKE 'perf_%'`
  );
  const existingIndexes = new Set(idxRes.rows.map((r) => r.indexname));
  const missingIndexes = REQUIRED_PERF_INDEXES.filter((idx) => !existingIndexes.has(idx));

  return {
    valid: missingTables.length === 0 && missingIndexes.length === 0,
    existingTables: Array.from(existingTables).sort(),
    missingTables,
    existingIndexes: Array.from(existingIndexes).sort(),
    missingIndexes,
  };
}

async function getMigrationStatus({ pool = db.getPool(), migrationsDir = DEFAULT_MIGRATIONS_DIR } = {}) {
  const files = listMigrationFiles(migrationsDir);
  let appliedMap = new Map();
  try {
    const res = await pool.query(
      'SELECT version, name, checksum, execution_ms, applied_at FROM perf_schema_migrations ORDER BY version ASC'
    );
    appliedMap = new Map(res.rows.map((r) => [r.version, r]));
  } catch (err) {
    if (err.code !== '42P01') throw err; // 42P01 = undefined_table on fresh DB
  }

  return files.map((file) => {
    const applied = appliedMap.get(file.version) || null;
    return {
      version: file.version,
      name: file.name,
      applied: Boolean(applied),
      checksumMatch: applied ? applied.checksum === file.checksum : null,
      appliedAt: applied?.applied_at || null,
      executionMs: applied?.execution_ms ?? null,
    };
  });
}

async function runMigrations({
  pool = db.getPool(),
  migrationsDir = DEFAULT_MIGRATIONS_DIR,
  logger = console,
  validate = true,
} = {}) {
  const migrations = listMigrationFiles(migrationsDir);
  const client = await pool.connect();
  const applied = [];
  const skipped = [];

  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_ID]);
    await ensureMigrationsTable(client);

    const existingRes = await client.query(
      'SELECT version, name, checksum FROM perf_schema_migrations ORDER BY version ASC'
    );
    const existingByVersion = new Map(existingRes.rows.map((r) => [r.version, r]));

    for (const migration of migrations) {
      const prior = existingByVersion.get(migration.version);
      if (prior) {
        if (prior.checksum !== migration.checksum) {
          throw new Error(
            `Migration checksum mismatch for ${migration.name}: expected ${prior.checksum}, found ${migration.checksum}. Never edit an already-applied migration; add a new versioned migration instead.`
          );
        }
        skipped.push(migration.name);
        continue;
      }

      const startMs = Date.now();
      logger.info?.(`[pedp-migrate] Applying migration ${migration.name}...`);
      try {
        await client.query('BEGIN');
        await client.query(migration.sql);
        const executionMs = Date.now() - startMs;
        await client.query(
          `INSERT INTO perf_schema_migrations (version, name, checksum, execution_ms)
           VALUES ($1, $2, $3, $4)`,
          [migration.version, migration.name, migration.checksum, executionMs]
        );
        await client.query('COMMIT');
        applied.push({ version: migration.version, name: migration.name, executionMs });
        logger.info?.(`[pedp-migrate] Applied ${migration.name} in ${executionMs}ms.`);
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch (_) {
          // Ignore rollback failure if connection dropped
        }
        logger.error?.(
          `[pedp-migrate] Migration ${migration.name} FAILED and was rolled back: ${err.message}`
        );
        const wrapped = new Error(`Migration ${migration.name} failed: ${err.message}`);
        wrapped.cause = err;
        wrapped.migration = migration.name;
        throw wrapped;
      }
    }
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_ID]);
    } catch (_) {
      // Lock automatically released when session ends
    }
    client.release();
  }

  let validation = null;
  if (validate) {
    validation = await validateSchema(pool);
    if (!validation.valid) {
      throw new Error(
        `Schema validation failed after migrations. Missing tables: [${validation.missingTables.join(', ')}], missing indexes: [${validation.missingIndexes.join(', ')}]`
      );
    }
  }

  return {
    totalMigrations: migrations.length,
    applied,
    skipped,
    validation,
  };
}

if (require.main === module) {
  (async () => {
    try {
      const result = await runMigrations();
      console.log(
        `[pedp-migrate] Complete: applied=${result.applied.length}, skipped=${result.skipped.length}, schemaValid=${result.validation?.valid}`
      );
      await db.closePool();
      process.exit(0);
    } catch (err) {
      console.error('[pedp-migrate] Fatal error:', err.message);
      await db.closePool().catch(() => {});
      process.exit(1);
    }
  })();
}

module.exports = {
  DEFAULT_MIGRATIONS_DIR,
  REQUIRED_PERF_TABLES,
  REQUIRED_PERF_INDEXES,
  computeChecksum,
  listMigrationFiles,
  runMigrations,
  validateSchema,
  getMigrationStatus,
};
