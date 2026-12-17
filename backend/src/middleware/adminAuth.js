const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const config = require('../config/env');

const MAX_AUDIT_ENTRIES = 200;
const auditLog = [];

function recordAuditEvent({ action, actor = 'dashboard-admin', ip = '', details = {}, outcome = 'allowed' }) {
  const entry = {
    id: crypto.randomBytes(6).toString('hex'),
    timestamp: new Date().toISOString(),
    action,
    actor,
    ip: String(ip || '').slice(0, 64),
    outcome,
    details,
  };
  if (auditLog.length >= MAX_AUDIT_ENTRIES) {
    auditLog.shift();
  }
  auditLog.push(entry);
  return entry;
}

function getAuditLog() {
  return [...auditLog].reverse();
}

function safeCompareTokens(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const bufA = Buffer.from(provided);
  const bufB = Buffer.from(expected);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function requireAdminToken(req, res, next) {
  const expected = config.security.adminApiToken;
  const headerToken =
    req.headers['x-pedp-admin-token'] ||
    (typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')
      ? req.headers.authorization.slice(7).trim()
      : '');

  if (!headerToken || !safeCompareTokens(String(headerToken).trim(), expected)) {
    recordAuditEvent({
      action: `${req.method} ${req.originalUrl}`,
      actor: 'unauthorized',
      ip: req.ip,
      outcome: 'denied',
      details: { reason: 'Invalid or missing X-PEDP-Admin-Token' },
    });
    return res.status(403).json({
      error: 'Forbidden',
      message: 'Valid X-PEDP-Admin-Token header is required for test execution and control endpoints.',
    });
  }

  return next();
}

function createManagementRateLimiter() {
  return rateLimit({
    windowMs: 60 * 1000,
    max: config.security.managementRateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => config.nodeEnv === 'test',
    message: {
      error: 'TooManyRequests',
      message: 'Management API rate limit exceeded. Please wait before issuing another control command.',
    },
  });
}

module.exports = {
  requireAdminToken,
  createManagementRateLimiter,
  recordAuditEvent,
  getAuditLog,
};
