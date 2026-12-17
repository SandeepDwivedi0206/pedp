const { isDbPersistenceEnabled } = require('../persistence/persistenceState');
const journeyRepository = require('../persistence/journeyRepository');
const appRepository = require('../persistence/appRepository');
const { inspectJourneyDefinition } = require('../workload/journeyDefinition');
const { validateTargetUrl } = require('../security/targetPolicy');
const { AppError } = require('../utils/errors');

function requireDbPersistence() {
  if (!isDbPersistenceEnabled()) {
    throw new AppError(
      'PostgreSQL persistence is required for durable journey definitions',
      503,
      'PersistenceUnavailable'
    );
  }
}

async function resolveAppContext(applicationId, environmentId = null) {
  if (!applicationId) return { resolvedEnvId: environmentId || null };
  if (isDbPersistenceEnabled()) {
    const resolved = await appRepository.resolveAppAndEnvironment(applicationId, environmentId);
    validateTargetUrl(resolved.baseUrl, { isBuiltIn: Boolean(resolved.builtIn) });
    return { resolvedEnvId: resolved.environmentId };
  }
  return { resolvedEnvId: environmentId || null };
}

async function listJourneys(req, res, next) {
  try {
    requireDbPersistence();
    const items = await journeyRepository.listJourneys({
      applicationId: req.query.applicationId || null,
      environmentId: req.query.environmentId || null,
    });
    res.status(200).json({ total: items.length, data: items });
  } catch (err) {
    next(err);
  }
}

async function getJourneyById(req, res, next) {
  try {
    requireDbPersistence();
    const item = await journeyRepository.getJourneyByKey(req.params.id, {
      version: req.query.version || null,
    });
    res.status(200).json({ data: item });
  } catch (err) {
    next(err);
  }
}

async function listJourneyVersions(req, res, next) {
  try {
    requireDbPersistence();
    const versions = await journeyRepository.listJourneyVersions(req.params.id);
    res.status(200).json({ total: versions.length, data: versions });
  } catch (err) {
    next(err);
  }
}

async function createJourney(req, res, next) {
  try {
    requireDbPersistence();
    const body = req.body || {};
    const ctx = await resolveAppContext(body.applicationId, body.environmentId || null);
    const created = await journeyRepository.createJourney(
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

async function createJourneyVersion(req, res, next) {
  try {
    requireDbPersistence();
    const body = req.body || {};
    if (body.applicationId) {
      await resolveAppContext(body.applicationId, body.environmentId || null);
    }
    const created = await journeyRepository.createNewJourneyVersion(req.params.id, body, {
      ip: req.ip,
      correlationId: req.headers['x-correlation-id'] || null,
    });
    res.status(201).json({ data: created });
  } catch (err) {
    next(err);
  }
}

async function deleteJourney(req, res, next) {
  try {
    requireDbPersistence();
    const removed = await journeyRepository.softDeleteJourney(req.params.id, {
      ip: req.ip,
      correlationId: req.headers['x-correlation-id'] || null,
    });
    res.status(200).json({
      data: removed,
      message: `Journey '${req.params.id}' soft-deleted (historical run references preserved)`,
    });
  } catch (err) {
    next(err);
  }
}

async function validateJourney(req, res, next) {
  try {
    const body = req.body || {};
    if (body.applicationId && isDbPersistenceEnabled()) {
      await resolveAppContext(body.applicationId, body.environmentId || null);
    }
    const result = inspectJourneyDefinition(body);
    res.status(result.valid ? 200 : 400).json({
      valid: result.valid,
      errors: result.errors,
      referencedParameters: result.referencedParameters,
      extractedVariables: result.extractedVariables,
      definitionHash: result.journey.definitionHash,
      normalized: result.journey,
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listJourneys,
  getJourneyById,
  listJourneyVersions,
  createJourney,
  createJourneyVersion,
  deleteJourney,
  validateJourney,
};
