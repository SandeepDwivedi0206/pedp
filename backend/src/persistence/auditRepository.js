const crypto = require('crypto');
const db = require('../db/pool');
const { redactSensitiveText } = require('../security/targetPolicy');
const { isDbPersistenceEnabled } = require('./persistenceState');

const SENSITIVE_KEY_REGEX =
  /(password|passwd|secret|token|authorization|api[-_]?key|cookie|credential|x-auth|private[-_]?key|encrypted_payload)/i;

const MAX_MEMORY_AUDIT_ENTRIES = 200;
const memoryAuditLog = [];

function sanitizeAuditValue(value, depth = 0) {
  if (depth > 6) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return redactSensitiveText(value).slice(0, 1000);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeAuditValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const clean = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_REGEX.test(k)) {
        clean[k] = '[REDACTED]';
      } else {
        clean[k] = sanitizeAuditValue(v, depth + 1);
      }
    }
    return clean;
  }
  return String(value);
}

function pushMemoryEntry(entry) {
  if (memoryAuditLog.length >= MAX_MEMORY_AUDIT_ENTRIES) {
    memoryAuditLog.shift();
  }
  memoryAuditLog.push(entry);
}

/**
 * Records an audit event durably to PostgreSQL (perf_audit_events, append-only)
 * when DB persistence is active, and keeps a sanitized in-memory copy for fast
 * synchronous callers and DB-less unit tests.
 *
 * NEVER persists passwords, Authorization headers, API keys, or decrypted secrets.
 */
function recordAuditEvent({
  action,
  actor = 'dashboard-admin',
  entityType = null,
  entityId = null,
  ip = '',
  sourceIp = '',
  correlationId = null,
  details = {},
  metadata = null,
  outcome = 'allowed',
  pool = null,
}) {
  const sanitizedMetadata = sanitizeAuditValue(metadata || details || {});
  const resolvedIp = String(sourceIp || ip || '').slice(0, 64);
  const entry = {
    id: crypto.randomBytes(6).toString('hex'),
    timestamp: new Date().toISOString(),
    action: String(action || 'UNKNOWN').slice(0, 128),
    actor: String(actor || 'system').slice(0, 128),
    entityType: entityType ? String(entityType).slice(0, 64) : null,
    entityId: entityId ? String(entityId).slice(0, 128) : null,
    outcome: String(outcome || 'allowed').slice(0, 64),
    correlationId: correlationId ? String(correlationId).slice(0, 128) : null,
    ip: resolvedIp,
    details: sanitizedMetadata,
  };

  pushMemoryEntry(entry);

  if (pool || isDbPersistenceEnabled()) {
    const queryFn = pool ? pool.query.bind(pool) : db.query;
    const writePromise = queryFn(
      `INSERT INTO perf_audit_events
         (event_uid, actor, action, entity_type, entity_id, outcome, correlation_id, source_ip, metadata_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)`,
      [
        entry.id,
        entry.actor,
        entry.action,
        entry.entityType,
        entry.entityId,
        entry.outcome,
        entry.correlationId,
        entry.ip || null,
        JSON.stringify(sanitizedMetadata),
        entry.timestamp,
      ]
    ).catch((err) => {
      console.warn('[pedp-audit] Failed to persist audit event:', err.message);
    });
    entry._persisted = writePromise;
  }

  return entry;
}

async function recordAuditEventAsync(params) {
  const entry = recordAuditEvent(params);
  if (entry._persisted) {
    await entry._persisted;
  }
  return entry;
}

function getMemoryAuditLog() {
  return [...memoryAuditLog].reverse();
}

function resetMemoryAuditLog() {
  memoryAuditLog.length = 0;
}

async function queryAuditEvents({
  entityType = null,
  entityId = null,
  action = null,
  limit = 100,
  offset = 0,
  pool = null,
} = {}) {
  const safeLimit = Math.min(500, Math.max(1, Number.parseInt(limit, 10) || 100));
  const safeOffset = Math.max(0, Number.parseInt(offset, 10) || 0);

  if (!pool && !isDbPersistenceEnabled()) {
    let items = getMemoryAuditLog();
    if (entityType) items = items.filter((e) => e.entityType === entityType);
    if (entityId) items = items.filter((e) => e.entityId === entityId);
    if (action) items = items.filter((e) => e.action === action);
    return {
      total: items.length,
      data: items.slice(safeOffset, safeOffset + safeLimit),
      source: 'memory',
    };
  }

  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const conditions = [];
  const values = [];
  if (entityType) {
    values.push(entityType);
    conditions.push(`entity_type = $${values.length}`);
  }
  if (entityId) {
    values.push(entityId);
    conditions.push(`entity_id = $${values.length}`);
  }
  if (action) {
    values.push(action);
    conditions.push(`action = $${values.length}`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const countRes = await queryFn(`SELECT COUNT(*)::int AS total FROM perf_audit_events ${where}`, values);
  values.push(safeLimit, safeOffset);
  const rowsRes = await queryFn(
    `SELECT event_uid AS id, actor, action, entity_type AS "entityType", entity_id AS "entityId",
            outcome, correlation_id AS "correlationId", source_ip AS ip,
            metadata_json AS details, created_at AS timestamp
     FROM perf_audit_events
     ${where}
     ORDER BY created_at DESC, id DESC
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );

  return {
    total: countRes.rows[0]?.total || 0,
    data: rowsRes.rows,
    source: 'postgresql',
  };
}

module.exports = {
  sanitizeAuditValue,
  recordAuditEvent,
  recordAuditEventAsync,
  getMemoryAuditLog,
  resetMemoryAuditLog,
  queryAuditEvents,
};
