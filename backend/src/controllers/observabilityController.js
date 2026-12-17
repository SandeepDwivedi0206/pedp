/**
 * PEDP P5 — Enterprise Observability REST API Controller (/api/observability)
 */

const observabilityService = require('../observability/observabilityService');
const testExecutionService = require('../services/testExecutionService');
const { NotFoundError } = require('../utils/errors');

function getActor(req) {
  return req.headers['x-pedp-actor'] ? String(req.headers['x-pedp-actor']).slice(0, 128) : 'dashboard-admin';
}

function getSourceIp(req) {
  return String(req.ip || req.socket?.remoteAddress || '').slice(0, 64);
}

// --- Capabilities & Operational Health ---

async function getCapabilities(_req, res, next) {
  try {
    res.status(200).json({ data: observabilityService.getCapabilities() });
  } catch (err) {
    next(err);
  }
}

async function getHealth(_req, res, next) {
  try {
    const data = await observabilityService.getOperationalHealth();
    res.status(200).json({ data });
  } catch (err) {
    next(err);
  }
}

// --- Providers ---

async function listProviders(req, res, next) {
  try {
    const includeArchived = String(req.query.includeArchived || '').toLowerCase() === 'true';
    const providerType = req.query.providerType || null;
    const data = await observabilityService.listProviders({ includeArchived, providerType });
    res.status(200).json({ count: data.length, data });
  } catch (err) {
    next(err);
  }
}

async function createProvider(req, res, next) {
  try {
    const data = await observabilityService.createProvider(req.body || {}, {
      actor: getActor(req),
      ip: getSourceIp(req),
    });
    res.status(201).json({ data });
  } catch (err) {
    next(err);
  }
}

async function getProvider(req, res, next) {
  try {
    const data = await observabilityService.getProvider(req.params.id);
    res.status(200).json({ data });
  } catch (err) {
    next(err);
  }
}

async function updateProvider(req, res, next) {
  try {
    const data = await observabilityService.updateProvider(req.params.id, req.body || {}, {
      actor: getActor(req),
      ip: getSourceIp(req),
    });
    res.status(200).json({ data });
  } catch (err) {
    next(err);
  }
}

async function deleteProvider(req, res, next) {
  try {
    const data = await observabilityService.archiveProvider(req.params.id, {
      actor: getActor(req),
      ip: getSourceIp(req),
    });
    res.status(200).json({ data });
  } catch (err) {
    next(err);
  }
}

async function checkProviderHealth(req, res, next) {
  try {
    const data = await observabilityService.checkProviderHealth(req.params.id);
    res.status(200).json({ data });
  } catch (err) {
    next(err);
  }
}

// --- Application / Environment Mappings ---

async function listMappings(req, res, next) {
  try {
    const data = await observabilityService.listMappings({
      applicationId: req.query.applicationId || null,
      environmentId: req.query.environmentId || null,
      providerId: req.query.providerId ? Number(req.query.providerId) : null,
      includeArchived: String(req.query.includeArchived || '').toLowerCase() === 'true',
    });
    res.status(200).json({ count: data.length, data });
  } catch (err) {
    next(err);
  }
}

async function createMapping(req, res, next) {
  try {
    const data = await observabilityService.createMapping(req.body || {}, {
      actor: getActor(req),
      ip: getSourceIp(req),
    });
    res.status(201).json({ data });
  } catch (err) {
    next(err);
  }
}

async function updateMapping(req, res, next) {
  try {
    const data = await observabilityService.updateMapping(req.params.id, req.body || {}, {
      actor: getActor(req),
      ip: getSourceIp(req),
    });
    res.status(200).json({ data });
  } catch (err) {
    next(err);
  }
}

async function deleteMapping(req, res, next) {
  try {
    const data = await observabilityService.deleteMapping(req.params.id, {
      actor: getActor(req),
      ip: getSourceIp(req),
    });
    res.status(200).json({ data });
  } catch (err) {
    next(err);
  }
}

// --- Run Observability ---

async function loadRunDetailSafe(runId) {
  try {
    if (typeof testExecutionService.getRunByIdAsync === 'function') {
      return await testExecutionService.getRunByIdAsync(runId);
    }
    return testExecutionService.getRunById(runId);
  } catch (_) {
    return null;
  }
}

async function getRunMetrics(req, res, next) {
  try {
    const { runId } = req.params;
    const runDetail = await loadRunDetailSafe(runId);
    const data = await observabilityService.getRunMetrics({
      runId,
      runDetail,
      providerId: req.query.providerId ? Number(req.query.providerId) : null,
      domain: req.query.domain || null,
      metricName: req.query.metricName || null,
      bucketSizeSec: req.query.bucketSizeSec ? Number(req.query.bucketSizeSec) : null,
      limit: req.query.limit,
      offset: req.query.offset,
    });
    res.status(200).json({ data });
  } catch (err) {
    next(err);
  }
}

async function getRunSummary(req, res, next) {
  try {
    const { runId } = req.params;
    const baselineRunId = req.query.baselineRunId || null;
    const [runDetail, baselineRunDetail] = await Promise.all([
      loadRunDetailSafe(runId),
      baselineRunId ? loadRunDetailSafe(baselineRunId) : Promise.resolve(null),
    ]);
    const data = await observabilityService.getRunSummary({
      runId,
      runDetail,
      baselineRunId,
      baselineRunDetail,
      providerId: req.query.providerId ? Number(req.query.providerId) : null,
    });
    res.status(200).json({ data });
  } catch (err) {
    next(err);
  }
}

async function getRunTraces(req, res, next) {
  try {
    const { runId } = req.params;
    const runDetail = await loadRunDetailSafe(runId);
    const data = await observabilityService.getRunTraces({
      runId,
      runDetail,
      providerId: req.query.providerId ? Number(req.query.providerId) : null,
      service: req.query.service || null,
      errorOnly: String(req.query.errorOnly || '').toLowerCase() === 'true',
      operation: req.query.operation || null,
      limit: req.query.limit,
      offset: req.query.offset,
      liveFallback: String(req.query.liveFallback || '').toLowerCase() === 'true',
    });
    res.status(200).json({ data });
  } catch (err) {
    next(err);
  }
}

async function getRunCollectionStatus(req, res, next) {
  try {
    const { runId } = req.params;
    const collections = await observabilityService.listCollectionRunsForRun(runId);
    res.status(200).json({
      data: {
        runId,
        count: collections.length,
        latest: collections[0] || null,
        collections,
      },
    });
  } catch (err) {
    next(err);
  }
}

async function collectForRun(req, res, next) {
  try {
    const { runId } = req.params;
    const runDetail = await loadRunDetailSafe(runId);
    if (!runDetail) {
      throw new NotFoundError(`Performance test run '${runId}' not found`);
    }
    const results = await observabilityService.manualCollectForRun(runDetail, {
      providerId: req.body?.providerId || null,
      includeTraces: req.body?.includeTraces !== false,
    });
    res.status(200).json({
      data: {
        runId,
        collectionsTriggered: results.length,
        results,
      },
    });
  } catch (err) {
    next(err);
  }
}

// --- Historical Application Observability ---

async function getApplicationMetrics(req, res, next) {
  try {
    const data = await observabilityService.getApplicationHistoricalMetrics({
      applicationId: req.params.applicationId,
      environmentId: req.query.environmentId || null,
      domain: req.query.domain || null,
      metricName: req.query.metricName || null,
      from: req.query.from || null,
      to: req.query.to || null,
      limit: req.query.limit,
      offset: req.query.offset,
    });
    res.status(200).json({ data });
  } catch (err) {
    next(err);
  }
}

async function getApplicationSummary(req, res, next) {
  try {
    const data = await observabilityService.getApplicationHistoricalSummary({
      applicationId: req.params.applicationId,
      environmentId: req.query.environmentId || null,
      limit: req.query.limit,
    });
    res.status(200).json({ data });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getCapabilities,
  getHealth,
  listProviders,
  createProvider,
  getProvider,
  updateProvider,
  deleteProvider,
  checkProviderHealth,
  listMappings,
  createMapping,
  updateMapping,
  deleteMapping,
  getRunMetrics,
  getRunSummary,
  getRunTraces,
  getRunCollectionStatus,
  collectForRun,
  getApplicationMetrics,
  getApplicationSummary,
};
