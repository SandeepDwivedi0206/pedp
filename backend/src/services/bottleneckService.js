/**
 * PEDP Controlled Bottleneck Simulation & Database Optimization Service (Module 6)
 *
 * ALL simulations are strictly DISABLED by default and guarded against exposure
 * in non-demo production environments.
 *
 * Supported simulations:
 *   1. slowDbQuery       - Executes controlled PostgreSQL pg_sleep() inside db.query()
 *                          so slow SQL spans appear authentically in Datadog APM & DB metrics.
 *   2. artificialLatency - Injects bounded async delay (+ optional jitter) into Billing APIs.
 *   3. cpuBurn           - Runs bounded synchronous crypto.pbkdf2Sync work per Billing request.
 *   4. errorInjection    - Injects controlled HTTP 500/503 responses at a configured percentage.
 *   5. dbPoolContention  - Acquires and holds bounded pool clients to demonstrate wait queues.
 *
 * Supported real optimizations:
 *   - PostgreSQL secondary performance indexes (drop for unindexed demo / restore + ANALYZE)
 *   - Financial report response caching (Redis or in-memory TTL fallback)
 */

const crypto = require('crypto');
const config = require('../config/env');
const db = require('../db/pool');
const { ValidationError, AppError } = require('../utils/errors');

const PERFORMANCE_INDEXES = [
  {
    name: 'idx_claims_status_submission_date',
    createSql:
      'CREATE INDEX IF NOT EXISTS idx_claims_status_submission_date ON claims (claim_status, submission_date DESC)',
  },
  {
    name: 'idx_claims_funder_submission_date',
    createSql:
      'CREATE INDEX IF NOT EXISTS idx_claims_funder_submission_date ON claims (funder_id, submission_date DESC)',
  },
  {
    name: 'idx_claims_account_id',
    createSql: 'CREATE INDEX IF NOT EXISTS idx_claims_account_id ON claims (account_id)',
  },
  {
    name: 'idx_claims_provider_id',
    createSql: 'CREATE INDEX IF NOT EXISTS idx_claims_provider_id ON claims (provider_id)',
  },
  {
    name: 'idx_claims_billing_code',
    createSql: 'CREATE INDEX IF NOT EXISTS idx_claims_billing_code ON claims (billing_code)',
  },
  {
    name: 'idx_claims_submission_date',
    createSql: 'CREATE INDEX IF NOT EXISTS idx_claims_submission_date ON claims (submission_date DESC)',
  },
  {
    name: 'idx_payments_claim_status',
    createSql: 'CREATE INDEX IF NOT EXISTS idx_payments_claim_status ON payments (claim_id, payment_status)',
  },
  {
    name: 'idx_payments_date',
    createSql: 'CREATE INDEX IF NOT EXISTS idx_payments_date ON payments (payment_date DESC)',
  },
];

function createDefaultState() {
  return {
    slowDbQuery: { enabled: false, delayMs: 350 },
    artificialLatency: { enabled: false, delayMs: 250, jitterMs: 50 },
    cpuBurn: { enabled: false, durationMs: 40 },
    errorInjection: { enabled: false, errorRatePct: 10, statusCode: 503 },
    dbPoolContention: { enabled: false, heldConnections: 8, holdMs: 350 },
  };
}

let state = createDefaultState();
let activeHeldCount = 0;

function isSimulationAllowed() {
  if (process.env.NODE_ENV === 'production' && String(process.env.ENABLE_BOTTLENECK_SIMULATION).toLowerCase() !== 'true') {
    return false;
  }
  return config.bottleneck.simulationAllowed;
}

function assertSimulationAllowed() {
  if (!isSimulationAllowed()) {
    throw new AppError(
      'Bottleneck simulation controls are disabled in production environments.',
      403,
      'SimulationForbiddenInProduction'
    );
  }
}

function getState() {
  const activeSimulations = Object.entries(state)
    .filter(([, cfg]) => cfg.enabled)
    .map(([name]) => name);

  return {
    simulationAllowed: isSimulationAllowed(),
    activeCount: activeSimulations.length,
    activeSimulations,
    activeHeldConnections: activeHeldCount,
    simulations: JSON.parse(JSON.stringify(state)),
  };
}

function clampInt(val, min, max, fieldName, errors) {
  const parsed = Number.parseInt(val, 10);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    errors.push(`${fieldName} must be an integer between ${min} and ${max}`);
    return null;
  }
  return parsed;
}

function updateState(patch) {
  assertSimulationAllowed();
  if (!patch || typeof patch !== 'object') {
    throw new ValidationError('Bottleneck configuration payload must be a JSON object');
  }

  const errors = [];
  const next = JSON.parse(JSON.stringify(state));

  if (patch.slowDbQuery && typeof patch.slowDbQuery === 'object') {
    if (patch.slowDbQuery.enabled !== undefined) {
      next.slowDbQuery.enabled = Boolean(patch.slowDbQuery.enabled);
    }
    if (patch.slowDbQuery.delayMs !== undefined) {
      const v = clampInt(patch.slowDbQuery.delayMs, 10, 3000, 'slowDbQuery.delayMs', errors);
      if (v !== null) next.slowDbQuery.delayMs = v;
    }
  }

  if (patch.artificialLatency && typeof patch.artificialLatency === 'object') {
    if (patch.artificialLatency.enabled !== undefined) {
      next.artificialLatency.enabled = Boolean(patch.artificialLatency.enabled);
    }
    if (patch.artificialLatency.delayMs !== undefined) {
      const v = clampInt(patch.artificialLatency.delayMs, 10, 3000, 'artificialLatency.delayMs', errors);
      if (v !== null) next.artificialLatency.delayMs = v;
    }
    if (patch.artificialLatency.jitterMs !== undefined) {
      const v = clampInt(patch.artificialLatency.jitterMs, 0, 1000, 'artificialLatency.jitterMs', errors);
      if (v !== null) next.artificialLatency.jitterMs = v;
    }
  }

  if (patch.cpuBurn && typeof patch.cpuBurn === 'object') {
    if (patch.cpuBurn.enabled !== undefined) {
      next.cpuBurn.enabled = Boolean(patch.cpuBurn.enabled);
    }
    if (patch.cpuBurn.durationMs !== undefined) {
      const v = clampInt(patch.cpuBurn.durationMs, 5, 250, 'cpuBurn.durationMs', errors);
      if (v !== null) next.cpuBurn.durationMs = v;
    }
  }

  if (patch.errorInjection && typeof patch.errorInjection === 'object') {
    if (patch.errorInjection.enabled !== undefined) {
      next.errorInjection.enabled = Boolean(patch.errorInjection.enabled);
    }
    if (patch.errorInjection.errorRatePct !== undefined) {
      const v = clampInt(patch.errorInjection.errorRatePct, 1, 100, 'errorInjection.errorRatePct', errors);
      if (v !== null) next.errorInjection.errorRatePct = v;
    }
    if (patch.errorInjection.statusCode !== undefined) {
      const code = Number.parseInt(patch.errorInjection.statusCode, 10);
      if (![500, 502, 503, 504].includes(code)) {
        errors.push('errorInjection.statusCode must be one of 500, 502, 503, 504');
      } else {
        next.errorInjection.statusCode = code;
      }
    }
  }

  if (patch.dbPoolContention && typeof patch.dbPoolContention === 'object') {
    const maxSafeHold = Math.max(1, config.db.max - 2);
    if (patch.dbPoolContention.enabled !== undefined) {
      next.dbPoolContention.enabled = Boolean(patch.dbPoolContention.enabled);
    }
    if (patch.dbPoolContention.heldConnections !== undefined) {
      const v = clampInt(
        patch.dbPoolContention.heldConnections,
        1,
        maxSafeHold,
        'dbPoolContention.heldConnections',
        errors
      );
      if (v !== null) next.dbPoolContention.heldConnections = v;
    }
    if (patch.dbPoolContention.holdMs !== undefined) {
      const v = clampInt(patch.dbPoolContention.holdMs, 50, 2000, 'dbPoolContention.holdMs', errors);
      if (v !== null) next.dbPoolContention.holdMs = v;
    }
  }

  if (errors.length > 0) {
    throw new ValidationError('Invalid bottleneck simulation parameters', errors);
  }

  state = next;
  return getState();
}

function resetAll() {
  state = createDefaultState();
  return getState();
}

// ---------------------------------------------------------------------------
// Simulation Execution Helpers (called only by bottleneckMiddleware on Billing APIs)
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function applyArtificialLatency() {
  if (!state.artificialLatency.enabled) return 0;
  const jitter =
    state.artificialLatency.jitterMs > 0
      ? Math.floor(Math.random() * state.artificialLatency.jitterMs)
      : 0;
  const delay = state.artificialLatency.delayMs + jitter;
  await sleep(delay);
  return delay;
}

function applyCpuBurn() {
  if (!state.cpuBurn.enabled) return 0;
  const start = Date.now();
  const targetEnd = start + state.cpuBurn.durationMs;
  while (Date.now() < targetEnd) {
    crypto.pbkdf2Sync('pedp-synthetic-cpu-load', 'pedp-salt', 1200, 32, 'sha256');
  }
  return Date.now() - start;
}

async function applySlowDbQuery() {
  if (!state.slowDbQuery.enabled) return 0;
  const seconds = Number((state.slowDbQuery.delayMs / 1000).toFixed(3));
  const start = Date.now();
  await db.query('SELECT pg_sleep($1) AS simulated_slow_db_query', [seconds]);
  return Date.now() - start;
}

function triggerDbPoolContention() {
  if (!state.dbPoolContention.enabled) return;
  const targetHeld = Math.min(state.dbPoolContention.heldConnections, Math.max(1, config.db.max - 2));
  const toAcquire = Math.max(0, targetHeld - activeHeldCount);
  if (toAcquire <= 0) return;

  const holdSec = Number((state.dbPoolContention.holdMs / 1000).toFixed(3));
  for (let i = 0; i < toAcquire; i += 1) {
    activeHeldCount += 1;
    db.getPool()
      .connect()
      .then(async (client) => {
        try {
          await client.query('SELECT pg_sleep($1)', [holdSec]);
        } catch (_) {
          // ignore simulated contention query error
        } finally {
          client.release();
          activeHeldCount = Math.max(0, activeHeldCount - 1);
        }
      })
      .catch(() => {
        activeHeldCount = Math.max(0, activeHeldCount - 1);
      });
  }
}

function checkErrorInjection() {
  if (!state.errorInjection.enabled) return null;
  const roll = Math.random() * 100;
  if (roll < state.errorInjection.errorRatePct) {
    return {
      statusCode: state.errorInjection.statusCode,
      errorRatePct: state.errorInjection.errorRatePct,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Real PostgreSQL Index Optimization Controls
// ---------------------------------------------------------------------------

async function getDatabaseIndexStatus() {
  const indexNames = PERFORMANCE_INDEXES.map((i) => i.name);
  const res = await db.query(
    `
      SELECT indexname, tablename
      FROM pg_indexes
      WHERE schemaname = 'public' AND indexname = ANY($1::text[])
      ORDER BY indexname
    `,
    [indexNames]
  );

  const present = res.rows.map((r) => r.indexname);
  const missing = indexNames.filter((name) => !present.includes(name));

  // Measure live sample query execution plan (EXPLAIN ANALYZE)
  let samplePlan = null;
  try {
    const explainRes = await db.query(
      `
        EXPLAIN (ANALYZE, FORMAT JSON)
        SELECT id, claim_id, claim_amount, claim_status, submission_date
        FROM claims
        WHERE claim_status = 'APPROVED'
        ORDER BY submission_date DESC
        LIMIT 20
      `
    );
    const planRoot = explainRes.rows[0]?.['QUERY PLAN']?.[0];
    if (planRoot) {
      samplePlan = {
        nodeType: planRoot.Plan?.['Node Type'] || 'Unknown',
        executionTimeMs: Number((planRoot['Execution Time'] || 0).toFixed(2)),
        planningTimeMs: Number((planRoot['Planning Time'] || 0).toFixed(2)),
      };
    }
  } catch (_) {
    // Non-fatal if mocked in unit tests
  }

  return {
    allIndexesEnabled: missing.length === 0,
    presentCount: present.length,
    totalCount: indexNames.length,
    present,
    missing,
    samplePlan,
  };
}

async function setDatabaseIndexesEnabled(enabled) {
  assertSimulationAllowed();
  const client = await db.getPool().connect();
  try {
    if (enabled) {
      for (const idx of PERFORMANCE_INDEXES) {
        await client.query(idx.createSql);
      }
      await client.query('ANALYZE claims');
      await client.query('ANALYZE payments');
    } else {
      for (const idx of PERFORMANCE_INDEXES) {
        await client.query(`DROP INDEX IF EXISTS ${idx.name}`);
      }
      await client.query('ANALYZE claims');
      await client.query('ANALYZE payments');
    }
  } finally {
    client.release();
  }

  return getDatabaseIndexStatus();
}

module.exports = {
  PERFORMANCE_INDEXES,
  isSimulationAllowed,
  getState,
  updateState,
  resetAll,
  applyArtificialLatency,
  applyCpuBurn,
  applySlowDbQuery,
  triggerDbPoolContention,
  checkErrorInjection,
  getDatabaseIndexStatus,
  setDatabaseIndexesEnabled,
};
