const appConfigService = require('../services/appConfigService');
const { recordAuditEvent } = require('../middleware/adminAuth');

function listApps(req, res, next) {
  try {
    const apps = appConfigService.listApps();
    res.status(200).json({ total: apps.length, data: apps });
  } catch (err) {
    next(err);
  }
}

function createApp(req, res, next) {
  try {
    const created = appConfigService.createApp(req.body);
    recordAuditEvent({
      action: 'CREATE_TARGET_APP',
      ip: req.ip,
      outcome: 'created',
      details: { appId: created.id, name: created.name, baseUrl: created.baseUrl },
    });
    res.status(201).json({ data: created });
  } catch (err) {
    next(err);
  }
}

function updateApp(req, res, next) {
  try {
    const updated = appConfigService.updateApp(req.params.appId, req.body);
    recordAuditEvent({
      action: 'UPDATE_TARGET_APP',
      ip: req.ip,
      outcome: 'updated',
      details: { appId: updated.id, name: updated.name, baseUrl: updated.baseUrl },
    });
    res.status(200).json({ data: updated });
  } catch (err) {
    next(err);
  }
}

function deleteApp(req, res, next) {
  try {
    const removed = appConfigService.deleteApp(req.params.appId);
    recordAuditEvent({
      action: 'DELETE_TARGET_APP',
      ip: req.ip,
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
    const result = await appConfigService.testAppConnection(req.params.appId);
    res.status(200).json({ data: result });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listApps,
  createApp,
  updateApp,
  deleteApp,
  testConnection,
};
