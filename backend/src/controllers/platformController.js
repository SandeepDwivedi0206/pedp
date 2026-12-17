const { isDbPersistenceEnabled } = require('../persistence/persistenceState');
const runQueueRepository = require('../persistence/runQueueRepository');
const slaAndBaselineRepository = require('../persistence/slaAndBaselineRepository');
const { queryAuditEvents } = require('../persistence/auditRepository');
const { runRetentionCleanup } = require('../persistence/retentionService');
const { getMigrationStatus, validateSchema } = require('../db/migrate');
const { AppError } = require('../utils/errors');

function requireDbPersistence() {
  if (!isDbPersistenceEnabled()) {
    throw new AppError(
      'PostgreSQL platform persistence is not active in this runtime',
      503,
      'PersistenceUnavailable'
    );
  }
}

async function getQueueStatus(req, res, next) {
  try {
    requireDbPersistence();
    const snapshot = await runQueueRepository.getQueueSnapshot();
    res.status(200).json({ data: snapshot });
  } catch (err) {
    next(err);
  }
}

async function listSlaProfiles(req, res, next) {
  try {
    requireDbPersistence();
    const profiles = await slaAndBaselineRepository.listSlaProfiles({
      applicationId: req.query.applicationId || null,
      environmentId: req.query.environmentId || null,
      scenario: req.query.scenario || null,
    });
    res.status(200).json({ total: profiles.length, data: profiles });
  } catch (err) {
    next(err);
  }
}

async function createSlaProfile(req, res, next) {
  try {
    requireDbPersistence();
    const created = await slaAndBaselineRepository.createSlaProfile({
      ...req.body,
      ip: req.ip,
    });
    res.status(201).json({ data: created });
  } catch (err) {
    next(err);
  }
}

async function listBaselines(req, res, next) {
  try {
    requireDbPersistence();
    const baselines = await slaAndBaselineRepository.listBaselines({
      applicationId: req.query.applicationId || null,
      environmentId: req.query.environmentId || null,
      scenario: req.query.scenario || null,
      activeOnly: req.query.activeOnly === 'true',
    });
    res.status(200).json({ total: baselines.length, data: baselines });
  } catch (err) {
    next(err);
  }
}

async function promoteBaseline(req, res, next) {
  try {
    requireDbPersistence();
    const promoted = await slaAndBaselineRepository.promoteBaseline({
      runId: req.body?.runId,
      allowReplace: Boolean(req.body?.allowReplace),
      promotedBy: req.body?.promotedBy || 'dashboard-admin',
      promotionReason: req.body?.promotionReason || '',
      ip: req.ip,
    });
    res.status(201).json({ data: promoted });
  } catch (err) {
    next(err);
  }
}

async function getAuditEvents(req, res, next) {
  try {
    const result = await queryAuditEvents({
      entityType: req.query.entityType || null,
      entityId: req.query.entityId || null,
      action: req.query.action || null,
      limit: req.query.limit || 100,
      offset: req.query.offset || 0,
    });
    res.status(200).json({ total: result.total, source: result.source, data: result.data });
  } catch (err) {
    next(err);
  }
}

async function triggerRetention(req, res, next) {
  try {
    requireDbPersistence();
    const summary = await runRetentionCleanup({
      actor: 'dashboard-admin',
      overrides: req.body || {},
    });
    res.status(200).json({ data: summary });
  } catch (err) {
    next(err);
  }
}

async function getMigrationsInfo(req, res, next) {
  try {
    requireDbPersistence();
    const [migrations, schema] = await Promise.all([getMigrationStatus(), validateSchema()]);
    res.status(200).json({ data: { migrations, schema } });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getQueueStatus,
  listSlaProfiles,
  createSlaProfile,
  listBaselines,
  promoteBaseline,
  getAuditEvents,
  triggerRetention,
  getMigrationsInfo,
};
