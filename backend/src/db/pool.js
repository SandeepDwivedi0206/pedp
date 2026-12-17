const { Pool } = require('pg');
const config = require('../config/env');
const { dogstatsd } = require('../monitoring/dogstatsd');

const MAX_QUERY_SAMPLES = 2000;

const queryStats = {
  totalQueries: 0,
  errorQueries: 0,
  totalDurationMs: 0,
  maxDurationMs: 0,
  samples: [],
};

function detectSqlOperation(sqlText) {
  if (typeof sqlText !== 'string') return 'query';
  const match = sqlText.trim().match(/^([A-Za-z]+)/);
  return match ? match[1].toLowerCase() : 'query';
}

function recordQueryStat(durationMs, isError = false, sqlText = '') {
  queryStats.totalQueries += 1;
  if (isError) {
    queryStats.errorQueries += 1;
  }
  queryStats.totalDurationMs += durationMs;
  if (durationMs > queryStats.maxDurationMs) {
    queryStats.maxDurationMs = durationMs;
  }
  if (queryStats.samples.length >= MAX_QUERY_SAMPLES) {
    queryStats.samples.shift();
  }
  queryStats.samples.push(durationMs);

  dogstatsd.recordDbQuery({
    durationMs,
    isError,
    operation: detectSqlOperation(sqlText),
  });
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
}

let pool = null;

function createPool(customConfig = config.db) {
  return new Pool({
    host: customConfig.host,
    port: customConfig.port,
    database: customConfig.database,
    user: customConfig.user,
    password: customConfig.password,
    max: customConfig.max,
    idleTimeoutMillis: customConfig.idleTimeoutMillis,
    connectionTimeoutMillis: customConfig.connectionTimeoutMillis,
  });
}

function getPool() {
  if (!pool) {
    pool = createPool();
    pool.on('error', (err) => {
      // Log safe error message without exposing credentials
      console.error('[db] Unexpected idle client error:', err.message);
    });
  }
  return pool;
}

function setPool(customPool) {
  pool = customPool;
}

async function query(text, params = []) {
  const start = process.hrtime.bigint();
  try {
    const result = await getPool().query(text, params);
    const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
    recordQueryStat(durationMs, false, text);
    return result;
  } catch (err) {
    const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
    recordQueryStat(durationMs, true, text);
    throw err;
  }
}

async function withTransaction(fn) {
  const client = await getPool().connect();
  const instrumentedClient = {
    query: async (text, params = []) => {
      const start = process.hrtime.bigint();
      try {
        const result = await client.query(text, params);
        const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
        recordQueryStat(durationMs, false, text);
        return result;
      } catch (err) {
        const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
        recordQueryStat(durationMs, true, text);
        throw err;
      }
    },
  };

  try {
    await client.query('BEGIN');
    const result = await fn(instrumentedClient);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {
      // Ignore rollback errors if connection already dropped
    }
    throw err;
  } finally {
    client.release();
  }
}

async function checkHealth() {
  const start = process.hrtime.bigint();
  try {
    await query('SELECT 1 AS ok');
    const latencyMs = Number((Number(process.hrtime.bigint() - start) / 1e6).toFixed(2));
    return { status: 'up', latencyMs };
  } catch (err) {
    const latencyMs = Number((Number(process.hrtime.bigint() - start) / 1e6).toFixed(2));
    return { status: 'down', latencyMs, error: err.message };
  }
}

function getDbMetrics() {
  const activePool = pool;
  const avgMs =
    queryStats.totalQueries > 0
      ? Number((queryStats.totalDurationMs / queryStats.totalQueries).toFixed(2))
      : 0;

  return {
    pool: {
      totalCount: activePool ? activePool.totalCount : 0,
      idleCount: activePool ? activePool.idleCount : 0,
      waitingCount: activePool ? activePool.waitingCount : 0,
      maxConnections: config.db.max,
    },
    queries: {
      totalQueries: queryStats.totalQueries,
      errorQueries: queryStats.errorQueries,
      avgQueryMs: avgMs,
      maxQueryMs: Number(queryStats.maxDurationMs.toFixed(2)),
      p95QueryMs: percentile(queryStats.samples, 95),
    },
  };
}

function resetQueryStats() {
  queryStats.totalQueries = 0;
  queryStats.errorQueries = 0;
  queryStats.totalDurationMs = 0;
  queryStats.maxDurationMs = 0;
  queryStats.samples = [];
}

async function closePool() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

module.exports = {
  createPool,
  getPool,
  setPool,
  query,
  withTransaction,
  checkHealth,
  getDbMetrics,
  resetQueryStats,
  closePool,
};
