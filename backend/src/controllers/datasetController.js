const { isDbPersistenceEnabled } = require('../persistence/persistenceState');
const datasetRepository = require('../persistence/datasetRepository');
const appRepository = require('../persistence/appRepository');
const { getDatasetLimits } = require('../workload/datasetManager');
const { validateTargetUrl } = require('../security/targetPolicy');
const { AppError } = require('../utils/errors');

function requireDbPersistence() {
  if (!isDbPersistenceEnabled()) {
    throw new AppError(
      'PostgreSQL persistence is required for durable dataset management',
      503,
      'PersistenceUnavailable'
    );
  }
}

async function resolveAppScope(applicationId, environmentId = null) {
  if (!applicationId) return { resolvedEnvId: environmentId || null };
  const resolved = await appRepository.resolveAppAndEnvironment(applicationId, environmentId);
  validateTargetUrl(resolved.baseUrl, { isBuiltIn: Boolean(resolved.builtIn) });
  return { resolvedEnvId: resolved.environmentId };
}

async function listDatasets(req, res, next) {
  try {
    requireDbPersistence();
    const items = await datasetRepository.listDatasets({
      applicationId: req.query.applicationId || null,
      environmentId: req.query.environmentId || null,
    });
    const limits = getDatasetLimits();
    res.status(200).json({
      total: items.length,
      data: items,
      limits: {
        maxBytes: limits.maxBytes,
        maxRows: limits.maxRows,
        maxColumns: limits.maxColumns,
      },
    });
  } catch (err) {
    next(err);
  }
}

async function createDataset(req, res, next) {
  try {
    requireDbPersistence();
    const body = req.body || {};
    const ctx = await resolveAppScope(body.applicationId, body.environmentId || null);
    const created = await datasetRepository.createDataset(
      {
        ...body,
        environmentId: body.environmentId || ctx.resolvedEnvId,
      },
      {
        ip: req.ip,
        correlationId: req.headers['x-correlation-id'] || null,
      }
    );
    res.status(201).json({ data: created });
  } catch (err) {
    next(err);
  }
}

async function getDatasetById(req, res, next) {
  try {
    requireDbPersistence();
    const item = await datasetRepository.getDatasetByKey(req.params.id, {
      version: req.query.version || null,
    });
    res.status(200).json({ data: item });
  } catch (err) {
    next(err);
  }
}

async function deleteDataset(req, res, next) {
  try {
    requireDbPersistence();
    const removed = await datasetRepository.softDeleteDataset(req.params.id, {
      ip: req.ip,
      correlationId: req.headers['x-correlation-id'] || null,
    });
    res.status(200).json({
      data: removed,
      message: `Dataset '${req.params.id}' soft-deleted (historical run references preserved)`,
    });
  } catch (err) {
    next(err);
  }
}

async function validateDataset(req, res, next) {
  try {
    requireDbPersistence();
    const body = req.body || {};
    const result = await datasetRepository.validateStoredDataset(req.params.id, {
      version: body.version ?? req.query.version ?? null,
      applicationId: body.applicationId || null,
      environmentId: body.environmentId || null,
    });
    // Never expose resolvedPath to API clients!
    res.status(result.valid ? 200 : 400).json({
      valid: result.valid,
      errors: result.errors,
      dataset: result.dataset,
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listDatasets,
  createDataset,
  getDatasetById,
  deleteDataset,
  validateDataset,
};
