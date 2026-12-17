const bottleneckService = require('../services/bottleneckService');
const { reportCache } = require('../services/cacheService');
const { recordAuditEvent } = require('../middleware/adminAuth');
const { ValidationError } = require('../utils/errors');

function getBottlenecks(req, res) {
  res.status(200).json({ data: bottleneckService.getState() });
}

function updateBottlenecks(req, res, next) {
  try {
    const updated = bottleneckService.updateState(req.body);
    recordAuditEvent({
      action: 'UPDATE_BOTTLENECK_SIMULATION',
      ip: req.ip,
      outcome: 'applied',
      details: { activeSimulations: updated.activeSimulations },
    });
    res.status(200).json({ data: updated });
  } catch (err) {
    next(err);
  }
}

function resetBottlenecks(req, res, next) {
  try {
    const reset = bottleneckService.resetAll();
    recordAuditEvent({
      action: 'RESET_ALL_BOTTLENECKS',
      ip: req.ip,
      outcome: 'reset',
      details: {},
    });
    res.status(200).json({ data: reset });
  } catch (err) {
    next(err);
  }
}

async function getOptimizationStatus(req, res, next) {
  try {
    const indexes = await bottleneckService.getDatabaseIndexStatus();
    const cache = reportCache.getStatus();
    res.status(200).json({
      data: {
        indexes,
        cache,
      },
    });
  } catch (err) {
    next(err);
  }
}

async function toggleDatabaseIndexes(req, res, next) {
  try {
    if (!req.body || typeof req.body.enabled !== 'boolean') {
      throw new ValidationError('Request body must include boolean field "enabled"');
    }
    const status = await bottleneckService.setDatabaseIndexesEnabled(req.body.enabled);
    recordAuditEvent({
      action: req.body.enabled ? 'ENABLE_DB_INDEXES' : 'DROP_DB_INDEXES',
      ip: req.ip,
      outcome: 'applied',
      details: { presentCount: status.presentCount, totalCount: status.totalCount },
    });
    res.status(200).json({ data: status });
  } catch (err) {
    next(err);
  }
}

function toggleReportCache(req, res, next) {
  try {
    if (!req.body || typeof req.body.enabled !== 'boolean') {
      throw new ValidationError('Request body must include boolean field "enabled"');
    }
    const status = reportCache.configure({
      enabled: req.body.enabled,
      ttlSeconds: req.body.ttlSeconds,
    });
    recordAuditEvent({
      action: req.body.enabled ? 'ENABLE_REPORT_CACHE' : 'DISABLE_REPORT_CACHE',
      ip: req.ip,
      outcome: 'applied',
      details: { ttlSeconds: status.ttlSeconds, backend: status.backend },
    });
    res.status(200).json({ data: status });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getBottlenecks,
  updateBottlenecks,
  resetBottlenecks,
  getOptimizationStatus,
  toggleDatabaseIndexes,
  toggleReportCache,
};
