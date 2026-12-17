const appConfigService = require('../services/appConfigService');
const { recordAuditEvent } = require('../middleware/adminAuth');

async function listApps(req, res, next) {
  try {
    const apps = await appConfigService.listAppsAsync({
      includeInactive: req.query.includeInactive === 'true',
    });
    res.status(200).json({ total: apps.length, data: apps });
  } catch (err) {
    next(err);
  }
}

async function createApp(req, res, next) {
  try {
    const created = await appConfigService.createAppAsync(req.body);
    recordAuditEvent({
      action: 'CREATE_TARGET_APP',
      entityType: 'application',
      entityId: created.id,
      ip: req.ip,
      correlationId: req.headers['x-correlation-id'] || null,
      outcome: 'created',
      details: { appId: created.id, name: created.name, baseUrl: created.baseUrl },
    });
    res.status(201).json({ data: created });
  } catch (err) {
    next(err);
  }
}

async function updateApp(req, res, next) {
  try {
    const updated = await appConfigService.updateAppAsync(req.params.appId, req.body);
    recordAuditEvent({
      action: 'UPDATE_TARGET_APP',
      entityType: 'application',
      entityId: updated.id,
      ip: req.ip,
      correlationId: req.headers['x-correlation-id'] || null,
      outcome: 'updated',
      details: { appId: updated.id, name: updated.name, baseUrl: updated.baseUrl },
    });
    res.status(200).json({ data: updated });
  } catch (err) {
    next(err);
  }
}

async function createEnvironment(req, res, next) {
  try {
    const updated = await appConfigService.createEnvironmentAsync(req.params.appId, req.body);
    recordAuditEvent({
      action: 'CREATE_TARGET_ENVIRONMENT',
      entityType: 'application',
      entityId: updated.id,
      ip: req.ip,
      correlationId: req.headers['x-correlation-id'] || null,
      outcome: 'created',
      details: { appId: updated.id, environmentName: req.body?.name, baseUrl: req.body?.baseUrl },
    });
    res.status(201).json({ data: updated });
  } catch (err) {
    next(err);
  }
}

async function deleteApp(req, res, next) {
  try {
    const removed = await appConfigService.deleteAppAsync(req.params.appId);
    recordAuditEvent({
      action: 'DELETE_TARGET_APP',
      entityType: 'application',
      entityId: removed.id,
      ip: req.ip,
      correlationId: req.headers['x-correlation-id'] || null,
      outcome: 'deleted',
      details: { appId: removed.id, name: removed.name },
    });
    res.status(200).json({ data: removed });
  } catch (err) {
    next(err);
  }
}

async function testConnection(req, res, next) {
  try {
    const result = await appConfigService.testAppConnection(req.params.appId, {
      environmentId: req.query.environmentId || req.body?.environmentId || null,
    });
    res.status(200).json({ data: result });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listApps,
  createApp,
  updateApp,
  createEnvironment,
  deleteApp,
  testConnection,
};
