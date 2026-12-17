/**
 * Durable PostgreSQL Repository for SLA Profiles & Versioned Baselines (P3)
 *
 * Guarantees:
 *   - SLA profiles persist per (application, environment, scenario) with explicit units.
 *   - Baselines are NEVER silently overwritten: replacing an active baseline requires
 *     explicit `allowReplace: true`, increments version, preserves historical rows,
 *     and records an append-only audit event.
 */

const crypto = require('crypto');
const db = require('../db/pool');
const { ValidationError, NotFoundError, ConflictError } = require('../utils/errors');
const { recordAuditEventAsync } = require('./auditRepository');

const DEFAULT_UNITS = {
  latency: 'ms',
  throughput: 'req/s',
  errorRate: '%',
  cpu: '%',
  memory: '%',
};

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

function mapSlaRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    profileKey: row.profile_key,
    applicationId: row.application_id,
    environmentId: row.environment_id,
    scenario: row.scenario,
    name: row.name,
    thresholds: {
      p95ResponseTimeMs: row.p95_latency_ms !== null ? Number(row.p95_latency_ms) : null,
      p99ResponseTimeMs: row.p99_latency_ms !== null ? Number(row.p99_latency_ms) : null,
      avgResponseTimeMs: row.avg_latency_ms !== null ? Number(row.avg_latency_ms) : null,
      minThroughputRps: row.min_throughput_rps !== null ? Number(row.min_throughput_rps) : null,
      maxErrorRatePct: row.max_error_rate_pct !== null ? Number(row.max_error_rate_pct) : null,
      cpuWarningPct: row.cpu_warning_pct !== null ? Number(row.cpu_warning_pct) : null,
      memoryWarningPct: row.memory_warning_pct !== null ? Number(row.memory_warning_pct) : null,
      dbQueryP95Ms: row.db_query_p95_ms !== null ? Number(row.db_query_p95_ms) : null,
    },
    units: row.units_json || DEFAULT_UNITS,
    version: Number(row.version),
    isActive: Boolean(row.is_active),
    createdBy: row.created_by,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

function mapBaselineRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    applicationId: row.application_id,
    environmentId: row.environment_id,
    scenario: row.scenario,
    runId: row.run_id,
    version: Number(row.version),
    isActive: Boolean(row.is_active),
    metrics: row.metrics_json || {},
    units: row.units_json || DEFAULT_UNITS,
    promotedBy: row.promoted_by,
    promotionReason: row.promotion_reason || '',
    supersededById: row.superseded_by_id ? Number(row.superseded_by_id) : null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

async function createSlaProfile(
  {
    profileKey = null,
    applicationId = 'sample-billing',
    environmentId = 'sample-billing-default',
    scenario,
    name,
    p95LatencyMs = null,
    p99LatencyMs = null,
    avgLatencyMs = null,
    minThroughputRps = null,
    maxErrorRatePct = null,
    cpuWarningPct = null,
    memoryWarningPct = null,
    dbQueryP95Ms = null,
    units = DEFAULT_UNITS,
    createdBy = 'dashboard-admin',
    ip = '',
  },
  { pool = null } = {}
) {
  if (!scenario || !name) {
    throw new ValidationError('scenario and name are required to create an SLA profile');
  }
  const resolvedKey =
    profileKey ||
    `${applicationId}-${environmentId}-${scenario}-${crypto.randomBytes(3).toString('hex')}`.slice(0, 128);

  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const verRes = await queryFn(
    `SELECT COALESCE(MAX(version), 0)::int AS max_ver
     FROM perf_sla_profiles
     WHERE application_id = $1 AND environment_id = $2 AND scenario = $3`,
    [applicationId, environmentId, scenario]
  );
  const nextVersion = (verRes.rows[0]?.max_ver || 0) + 1;

  const res = await queryFn(
    `INSERT INTO perf_sla_profiles (
       profile_key, application_id, environment_id, scenario, name,
       p95_latency_ms, p99_latency_ms, avg_latency_ms,
       min_throughput_rps, max_error_rate_pct,
       cpu_warning_pct, memory_warning_pct, db_query_p95_ms,
       units_json, version, is_active, created_by
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,TRUE,$16)
     RETURNING *`,
    [
      resolvedKey,
      applicationId,
      environmentId,
      scenario,
      name,
      p95LatencyMs,
      p99LatencyMs,
      avgLatencyMs,
      minThroughputRps,
      maxErrorRatePct,
      cpuWarningPct,
      memoryWarningPct,
      dbQueryP95Ms,
      JSON.stringify(units || DEFAULT_UNITS),
      nextVersion,
      createdBy,
    ]
  );

  const profile = mapSlaRow(res.rows[0]);
  await recordAuditEventAsync({
    action: 'CREATE_SLA_PROFILE',
    actor: createdBy,
    entityType: 'sla_profile',
    entityId: profile.profileKey,
    outcome: 'created',
    ip,
    metadata: {
      applicationId,
      environmentId,
      scenario,
      version: profile.version,
    },
    pool,
  });

  return profile;
}

async function listSlaProfiles({ applicationId = null, environmentId = null, scenario = null, pool = null } = {}) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const conds = ['is_active = TRUE'];
  const vals = [];
  if (applicationId) {
    vals.push(applicationId);
    conds.push(`application_id = $${vals.length}`);
  }
  if (environmentId) {
    vals.push(environmentId);
    conds.push(`environment_id = $${vals.length}`);
  }
  if (scenario) {
    vals.push(scenario);
    conds.push(`scenario = $${vals.length}`);
  }

  const res = await queryFn(
    `SELECT * FROM perf_sla_profiles WHERE ${conds.join(' AND ')} ORDER BY updated_at DESC, id DESC`,
    vals
  );
  return res.rows.map(mapSlaRow);
}

/**
 * Promotes a COMPLETED performance run as the active baseline for (app, env, scenario).
 * Never silently overwrites an existing active baseline unless `allowReplace: true` is passed.
 */
async function promoteBaseline(
  {
    runId,
    allowReplace = false,
    promotedBy = 'dashboard-admin',
    promotionReason = '',
    ip = '',
  },
  { pool = null } = {}
) {
  if (!runId) {
    throw new ValidationError('runId is required to promote a baseline');
  }

  const created = await runTxWithPool(pool, async (client) => {
    const runRes = await client.query(`SELECT * FROM perf_runs WHERE run_id = $1`, [runId]);
    if (runRes.rows.length === 0) {
      throw new NotFoundError(`Performance run '${runId}' not found`);
    }
    const run = runRes.rows[0];
    if (run.status !== 'COMPLETED' || !run.summary_json) {
      throw new ValidationError(
        `Only COMPLETED runs with valid measured summaries can be promoted as baselines (run '${runId}' is ${run.status})`
      );
    }

    const activeRes = await client.query(
      `SELECT * FROM perf_baselines
       WHERE application_id = $1 AND environment_id = $2 AND scenario = $3 AND is_active = TRUE
       FOR UPDATE`,
      [run.application_id, run.environment_id, run.scenario]
    );

    const existingActive = activeRes.rows[0] || null;
    if (existingActive && !allowReplace) {
      throw new ConflictError(
        `Active baseline v${existingActive.version} (run '${existingActive.run_id}') already exists for (${run.application_id}/${run.environment_id}/${run.scenario}). Pass allowReplace=true to explicitly supersede it.`
      );
    }

    const maxVerRes = await client.query(
      `SELECT COALESCE(MAX(version), 0)::int AS max_ver
       FROM perf_baselines
       WHERE application_id = $1 AND environment_id = $2 AND scenario = $3`,
      [run.application_id, run.environment_id, run.scenario]
    );
    const nextVersion = (maxVerRes.rows[0]?.max_ver || 0) + 1;

    if (existingActive) {
      await client.query(
        `UPDATE perf_baselines SET is_active = FALSE WHERE id = $1`,
        [existingActive.id]
      );
    }

    const summary = run.summary_json;
    const metrics = {
      totalRequests: summary.totalRequests ?? null,
      avgResponseTimeMs: summary.avgResponseTimeMs ?? null,
      p90ResponseTimeMs: summary.p90ResponseTimeMs ?? null,
      p95ResponseTimeMs: summary.p95ResponseTimeMs ?? null,
      p99ResponseTimeMs: summary.p99ResponseTimeMs ?? null,
      throughputRps: summary.throughputRps ?? null,
      errorRatePct: summary.errorRatePct ?? null,
    };

    const insRes = await client.query(
      `INSERT INTO perf_baselines (
         application_id, environment_id, scenario, run_id,
         version, is_active, metrics_json, units_json,
         promoted_by, promotion_reason
       )
       VALUES ($1, $2, $3, $4, $5, TRUE, $6::jsonb, $7::jsonb, $8, $9)
       RETURNING *`,
      [
        run.application_id,
        run.environment_id,
        run.scenario,
        run.run_id,
        nextVersion,
        JSON.stringify(metrics),
        JSON.stringify(run.config_snapshot?.units || DEFAULT_UNITS),
        promotedBy,
        promotionReason || (existingActive ? `Explicitly superseded v${existingActive.version}` : 'Initial baseline'),
      ]
    );

    const newRow = insRes.rows[0];
    if (existingActive) {
      await client.query(
        `UPDATE perf_baselines SET superseded_by_id = $2 WHERE id = $1`,
        [existingActive.id, newRow.id]
      );
    }

    return {
      baseline: mapBaselineRow(newRow),
      supersededBaselineId: existingActive ? Number(existingActive.id) : null,
      supersededRunId: existingActive ? existingActive.run_id : null,
    };
  });

  await recordAuditEventAsync({
    action: 'PROMOTE_BASELINE',
    actor: promotedBy,
    entityType: 'baseline',
    entityId: String(created.baseline.id),
    outcome: 'promoted',
    ip,
    metadata: {
      runId: created.baseline.runId,
      applicationId: created.baseline.applicationId,
      environmentId: created.baseline.environmentId,
      scenario: created.baseline.scenario,
      version: created.baseline.version,
      supersededBaselineId: created.supersededBaselineId,
      supersededRunId: created.supersededRunId,
      reason: created.baseline.promotionReason,
    },
    pool,
  });

  return created.baseline;
}

async function listBaselines(
  { applicationId = null, environmentId = null, scenario = null, activeOnly = false, pool = null } = {}
) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const conds = [];
  const vals = [];
  if (applicationId) {
    vals.push(applicationId);
    conds.push(`application_id = $${vals.length}`);
  }
  if (environmentId) {
    vals.push(environmentId);
    conds.push(`environment_id = $${vals.length}`);
  }
  if (scenario) {
    vals.push(scenario);
    conds.push(`scenario = $${vals.length}`);
  }
  if (activeOnly) {
    conds.push('is_active = TRUE');
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const res = await queryFn(
    `SELECT * FROM perf_baselines ${where} ORDER BY created_at DESC, version DESC`,
    vals
  );
  return res.rows.map(mapBaselineRow);
}

async function getActiveBaseline({ applicationId, environmentId, scenario, pool = null }) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const res = await queryFn(
    `SELECT * FROM perf_baselines
     WHERE application_id = $1 AND environment_id = $2 AND scenario = $3 AND is_active = TRUE
     LIMIT 1`,
    [applicationId, environmentId, scenario]
  );
  return mapBaselineRow(res.rows[0] || null);
}

module.exports = {
  createSlaProfile,
  listSlaProfiles,
  promoteBaseline,
  listBaselines,
  getActiveBaseline,
};
