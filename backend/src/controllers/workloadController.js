const { isDbPersistenceEnabled } = require('../persistence/persistenceState');
const workloadRepository = require('../persistence/workloadRepository');
const journeyRepository = require('../persistence/journeyRepository');
const datasetRepository = require('../persistence/datasetRepository');
const appRepository = require('../persistence/appRepository');
const appConfigService = require('../services/appConfigService');
const { validateWorkloadDefinition } = require('../workload/workloadValidator');
const { inspectJourneyDefinition } = require('../workload/journeyDefinition');
const { buildExecutionTimeline } = require('../workload/compiler/jmeterStageCompiler');
const { validateTargetUrl } = require('../security/targetPolicy');
const { AppError } = require('../utils/errors');

function requireDbPersistence() {
  if (!isDbPersistenceEnabled()) {
    throw new AppError(
      'PostgreSQL persistence is required for durable workload definitions',
      503,
      'PersistenceUnavailable'
    );
  }
}

async function resolveTargetAndEnvironmentPolicy(applicationId, environmentId = null) {
  if (!applicationId) {
    return { targetBaseUrl: null, isBuiltIn: false, environmentPolicy: null, resolvedEnvId: null };
  }
  if (isDbPersistenceEnabled()) {
    const resolved = await appRepository.resolveAppAndEnvironment(applicationId, environmentId);
    return {
      targetBaseUrl: resolved.baseUrl,
      isBuiltIn: Boolean(resolved.builtIn),
      environmentPolicy: resolved.workloadPolicy || null,
      resolvedEnvId: resolved.environmentId,
    };
  }
  const app = appConfigService.getAppInternalById(applicationId);
  return {
    targetBaseUrl: app.baseUrl,
    isBuiltIn: Boolean(app.builtIn),
    environmentPolicy: app.workloadPolicy || null,
    resolvedEnvId: app.environmentId || `${app.id}-default`,
  };
}

async function listWorkloads(req, res, next) {
  try {
    requireDbPersistence();
    const items = await workloadRepository.listWorkloads({
      applicationId: req.query.applicationId || null,
      environmentId: req.query.environmentId || null,
      pattern: req.query.pattern || null,
      loadModel: req.query.loadModel || null,
    });
    res.status(200).json({ total: items.length, data: items });
  } catch (err) {
    next(err);
  }
}

async function getWorkloadById(req, res, next) {
  try {
    requireDbPersistence();
    const item = await workloadRepository.getWorkloadByKey(req.params.id, {
      version: req.query.version || null,
    });
    res.status(200).json({ data: item });
  } catch (err) {
    next(err);
  }
}

async function listWorkloadVersions(req, res, next) {
  try {
    requireDbPersistence();
    const versions = await workloadRepository.listWorkloadVersions(req.params.id);
    res.status(200).json({ total: versions.length, data: versions });
  } catch (err) {
    next(err);
  }
}

async function createWorkload(req, res, next) {
  try {
    requireDbPersistence();
    const body = req.body || {};
    const targetCtx = await resolveTargetAndEnvironmentPolicy(
      body.applicationId,
      body.environmentId || null
    );
    const result = await workloadRepository.createWorkload(
      {
        ...body,
        environmentId: body.environmentId || targetCtx.resolvedEnvId,
      },
      {
        environmentPolicy: targetCtx.environmentPolicy,
        targetBaseUrl: targetCtx.targetBaseUrl,
        isBuiltIn: targetCtx.isBuiltIn,
        ip: req.ip,
        correlationId: req.headers['x-correlation-id'] || null,
      }
    );
    res.status(201).json({
      data: result.workload,
      effectivePolicy: result.effectivePolicy,
      warnings: result.warnings,
    });
  } catch (err) {
    next(err);
  }
}

async function createWorkloadVersion(req, res, next) {
  try {
    requireDbPersistence();
    const body = req.body || {};
    const existing = await workloadRepository.getWorkloadByKey(req.params.id);
    const appId = body.applicationId || existing.applicationId;
    const envId = body.environmentId !== undefined ? body.environmentId : existing.environmentId;
    const targetCtx = await resolveTargetAndEnvironmentPolicy(appId, envId);

    const result = await workloadRepository.createNewWorkloadVersion(
      req.params.id,
      { ...body, applicationId: appId, environmentId: envId || targetCtx.resolvedEnvId },
      {
        environmentPolicy: targetCtx.environmentPolicy,
        targetBaseUrl: targetCtx.targetBaseUrl,
        isBuiltIn: targetCtx.isBuiltIn,
        ip: req.ip,
        correlationId: req.headers['x-correlation-id'] || null,
      }
    );
    res.status(201).json({
      data: result.workload,
      effectivePolicy: result.effectivePolicy,
      warnings: result.warnings,
    });
  } catch (err) {
    next(err);
  }
}

async function deleteWorkload(req, res, next) {
  try {
    requireDbPersistence();
    const removed = await workloadRepository.softDeleteWorkload(req.params.id, {
      ip: req.ip,
      correlationId: req.headers['x-correlation-id'] || null,
    });
    res.status(200).json({ data: removed });
  } catch (err) {
    next(err);
  }
}

async function validateWorkload(req, res, next) {
  try {
    const body = req.body || {};
    let targetCtx = {
      targetBaseUrl: body.targetBaseUrl || null,
      isBuiltIn: false,
      environmentPolicy: body.environmentPolicy || null,
    };

    if (body.applicationId) {
      targetCtx = await resolveTargetAndEnvironmentPolicy(
        body.applicationId,
        body.environmentId || null
      );
      if (body.environmentPolicy && typeof body.environmentPolicy === 'object') {
        targetCtx.environmentPolicy = {
          ...(targetCtx.environmentPolicy || {}),
          ...body.environmentPolicy,
        };
      }
    }

    // Enforce P1 target authorization policy (throws 403 for unauthorized targets)
    if (targetCtx.targetBaseUrl) {
      validateTargetUrl(targetCtx.targetBaseUrl, { isBuiltIn: Boolean(targetCtx.isBuiltIn) });
    }

    const result = validateWorkloadDefinition(body, {
      environmentPolicy: targetCtx.environmentPolicy,
      requireName: body.name !== undefined,
      requireApplicationId: false,
    });

    const statusCode = result.valid ? 200 : 400;
    res.status(statusCode).json({
      valid: result.valid,
      errors: result.errors,
      warnings: result.warnings,
      effectivePolicy: result.effectivePolicy,
      normalized: result.normalized,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/workloads/preview
 * Returns an authoritative server-side Execution Preview before queue submission.
 * Clearly distinguishes configured workload targets from measured performance.
 */
async function previewExecution(req, res, next) {
  try {
    const body = req.body || {};
    const applicationId = body.applicationId || 'sample-billing';
    const environmentId = body.environmentId || null;

    let appInfo = { id: applicationId, name: applicationId, builtIn: applicationId === 'sample-billing' };
    let envInfo = { id: environmentId || `${applicationId}-default`, name: 'default', baseUrl: body.targetBaseUrl || null };
    let envPolicy = body.environmentPolicy || null;

    if (isDbPersistenceEnabled()) {
      const resolved = await appRepository.resolveAppAndEnvironment(applicationId, environmentId);
      appInfo = { id: resolved.id, name: resolved.name, builtIn: Boolean(resolved.builtIn) };
      envInfo = { id: resolved.environmentId, name: resolved.environmentName || 'default', baseUrl: resolved.baseUrl };
      envPolicy = resolved.workloadPolicy || envPolicy;
    } else {
      const app = appConfigService.getAppInternalById(applicationId);
      appInfo = { id: app.id, name: app.name, builtIn: Boolean(app.builtIn) };
      envInfo = { id: app.environmentId || `${app.id}-default`, name: app.environmentName || 'default', baseUrl: app.baseUrl };
      envPolicy = app.workloadPolicy || envPolicy;
    }

    const targetValidation = validateTargetUrl(envInfo.baseUrl, { isBuiltIn: appInfo.builtIn });

    let workloadInput = body.workload || body;
    let workloadVersion = null;
    if (body.workloadId && isDbPersistenceEnabled()) {
      const storedWl = await workloadRepository.getWorkloadByKey(body.workloadId, { version: body.workloadVersion ?? null });
      workloadInput = storedWl;
      workloadVersion = storedWl.versionNumber;
    }

    const wlCheck = validateWorkloadDefinition(workloadInput, {
      environmentPolicy: envPolicy,
      requireName: true,
    });

    let journeySummary = null;
    let journeyErrors = [];
    if (body.journeyId && isDbPersistenceEnabled()) {
      const storedJ = await journeyRepository.getJourneyByKey(body.journeyId, { version: body.journeyVersion ?? null });
      journeySummary = {
        journeyId: storedJ.journeyKey,
        versionNumber: storedJ.versionNumber,
        name: storedJ.name,
        stepCount: storedJ.steps.length,
        steps: storedJ.steps.map((s) => ({
          executionOrder: s.executionOrder,
          stepKey: s.stepKey,
          name: s.name,
          stepType: s.stepType,
          httpMethod: s.httpMethod,
          requestPath: s.requestPath,
          expectedStatusCodes: s.expectedStatusCodes,
          extractorCount: (s.extractors || []).length,
          assertionCount: (s.assertions || []).length,
        })),
      };
    } else if (body.journey) {
      const jCheck = inspectJourneyDefinition(body.journey);
      journeyErrors = jCheck.errors;
      journeySummary = {
        journeyId: jCheck.journey.journeyKey,
        versionNumber: null,
        name: jCheck.journey.name,
        stepCount: jCheck.journey.steps.length,
        steps: jCheck.journey.steps.map((s) => ({
          executionOrder: s.executionOrder,
          stepKey: s.stepKey,
          name: s.name,
          stepType: s.stepType,
          httpMethod: s.httpMethod,
          requestPath: s.requestPath,
          expectedStatusCodes: s.expectedStatusCodes,
          extractorCount: (s.extractors || []).length,
          assertionCount: (s.assertions || []).length,
        })),
      };
    }

    let datasetSummary = null;
    let datasetErrors = [];
    if (body.datasetId && isDbPersistenceEnabled()) {
      const dsCheck = await datasetRepository.validateStoredDataset(body.datasetId, {
        version: body.datasetVersion ?? null,
        applicationId: appInfo.id,
        environmentId: envInfo.id,
      });
      if (!dsCheck.valid) datasetErrors = dsCheck.errors;
      datasetSummary = {
        datasetId: dsCheck.dataset.datasetKey,
        versionNumber: dsCheck.dataset.versionNumber,
        name: dsCheck.dataset.name,
        format: dsCheck.dataset.format,
        rowCount: dsCheck.dataset.rowCount,
        columns: dsCheck.dataset.columns,
        allocationMode: dsCheck.dataset.allocationMode,
        exhaustionPolicy: dsCheck.dataset.exhaustionPolicy,
        checksumSha256: dsCheck.dataset.checksumSha256,
        integrityValid: dsCheck.valid,
      };
    }

    const allErrors = [...wlCheck.errors, ...journeyErrors, ...datasetErrors];
    const timeline = wlCheck.valid
      ? buildExecutionTimeline(wlCheck.normalized, wlCheck.effectivePolicy)
      : { phases: [], totalDurationSeconds: wlCheck.normalized.totalExecutionDurationSeconds || 0 };

    res.status(allErrors.length === 0 ? 200 : 400).json({
      valid: allErrors.length === 0,
      errors: allErrors,
      warnings: wlCheck.warnings,
      preview: {
        application: appInfo,
        environment: { id: envInfo.id, name: envInfo.name },
        targetHost: targetValidation.parsedUrl.host,
        targetOrigin: targetValidation.parsedUrl.origin,
        executionEngine: wlCheck.normalized.executionEngine,
        workload: {
          workloadId: body.workloadId || wlCheck.normalized.workloadId || null,
          versionNumber: workloadVersion,
          name: wlCheck.normalized.name,
          pattern: wlCheck.normalized.pattern,
          loadModel: wlCheck.normalized.loadModel,
          configuredVirtualUsers: wlCheck.normalized.virtualUsers,
          configuredTargetRps: wlCheck.normalized.targetRps,
          concurrencyLimit: wlCheck.normalized.concurrencyLimit,
          rampUpSeconds: wlCheck.normalized.rampUpSeconds,
          warmUpSeconds: wlCheck.normalized.warmUpSeconds,
          coolDownSeconds: wlCheck.normalized.coolDownSeconds,
          totalConfiguredDurationSeconds: timeline.totalDurationSeconds,
          stages: timeline.phases,
        },
        journey: journeySummary,
        dataset: datasetSummary,
        effectivePolicy: wlCheck.effectivePolicy,
        measurementDisclaimer:
          'This preview displays configured workload targets and execution limits only. Actual achieved RPS, response times, and error rates are measured exclusively from real Apache JMeter JTL telemetry after execution.',
      },
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listWorkloads,
  getWorkloadById,
  listWorkloadVersions,
  createWorkload,
  createWorkloadVersion,
  deleteWorkload,
  validateWorkload,
  previewExecution,
};
