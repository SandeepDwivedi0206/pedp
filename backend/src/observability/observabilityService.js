/**
 * PEDP P5 — Unified Observability Facade Service
 *
 * Single cohesive entry point consumed by Express controllers, server lifecycle,
 * and non-blocking execution hooks from testExecutionService.js.
 */

// Ensure Datadog provider is registered in the extensible provider registry
require('./providers/datadog/datadogProvider');

const { CANONICAL_METRICS, TELEMETRY_DOMAINS, AVAILABILITY_STATES, CORRELATION_LEVELS, EVIDENCE_CLASSIFICATIONS } = require('./observabilityProvider');
const { listRegisteredProviderTypes } = require('./observabilityRegistry');
const { ALLOWED_DATADOG_SITES, getObservabilityConfig } = require('./observabilityConfig');
const { validateProviderInput, validateMappingInput } = require('./telemetryValidator');
const repository = require('./observabilityRepository');
const { collectTelemetryForRun, resetCollectorStateForTesting } = require('./telemetryCollector');
const { telemetryScheduler } = require('./telemetryScheduler');
const metricQueryService = require('./metricQueryService');
const traceQueryService = require('./traceQueryService');
const healthService = require('./observabilityHealthService');
const { nodeRuntimeAgent } = require('./agent/nodeRuntimeAgent');

function getCapabilities() {
  return {
    providers: listRegisteredProviderTypes(),
    allowedDatadogSites: Object.keys(ALLOWED_DATADOG_SITES),
    domains: Object.values(TELEMETRY_DOMAINS),
    availabilityStates: Object.values(AVAILABILITY_STATES),
    correlationLevels: Object.values(CORRELATION_LEVELS),
    evidenceClassifications: Object.values(EVIDENCE_CLASSIFICATIONS),
    canonicalMetrics: CANONICAL_METRICS,
    configuration: getObservabilityConfig(),
    runtimeAgentAvailable: true,
  };
}

async function createProvider(input, context = {}) {
  const validated = validateProviderInput(input, { isUpdate: false });
  return repository.createProvider(validated, context);
}

async function updateProvider(idOrKey, input, context = {}) {
  const validated = validateProviderInput(input, { isUpdate: true });
  return repository.updateProvider(idOrKey, validated, context);
}

async function createMapping(input, context = {}) {
  const validated = validateMappingInput(input, { isUpdate: false });
  return repository.createMapping(validated, context);
}

async function updateMapping(idOrKey, input, context = {}) {
  const validated = validateMappingInput(input, { isUpdate: true });
  return repository.updateMapping(idOrKey, validated, context);
}

async function manualCollectForRun(runRecord, options = {}) {
  return telemetryScheduler.triggerCollectionForRun(runRecord, {
    triggerSource: 'manual',
    includeTraces: options.includeTraces !== false,
    providerId: options.providerId || null,
    obsConfigOverrides: options.obsConfigOverrides || {},
    fetchImpl: options.fetchImpl || null,
    pool: options.pool || null,
  });
}

async function initializeObservabilityOnStartup({ pool = null } = {}) {
  nodeRuntimeAgent.start();
  const reconciled = await repository.reconcileInterruptedCollections({ pool });
  return { reconciledCollections: reconciled };
}

async function shutdownObservability() {
  nodeRuntimeAgent.stop();
  await telemetryScheduler.shutdown();
}

module.exports = {
  getCapabilities,
  listProviders: repository.listProviders,
  getProvider: repository.getProvider,
  createProvider,
  updateProvider,
  archiveProvider: repository.archiveProvider,
  checkProviderHealth: healthService.checkProviderHealth,
  getOperationalHealth: healthService.getObservabilityOperationalHealth,
  listMappings: repository.listMappings,
  createMapping,
  updateMapping,
  deleteMapping: repository.deleteMapping,
  collectTelemetryForRun,
  manualCollectForRun,
  listCollectionRunsForRun: repository.listCollectionRunsForRun,
  getRunMetrics: metricQueryService.getRunMetrics,
  getRunSummary: metricQueryService.getRunSummary,
  getRunTraces: traceQueryService.getRunTraces,
  getApplicationHistoricalMetrics: metricQueryService.getApplicationHistoricalMetrics,
  getApplicationHistoricalSummary: metricQueryService.getApplicationHistoricalSummary,
  onRunStarted: (runRecord, opts) => telemetryScheduler.onRunStarted(runRecord, opts),
  onRunCompleted: (runRecord, opts) => telemetryScheduler.onRunCompleted(runRecord, opts),
  initializeObservabilityOnStartup,
  shutdownObservability,
  resetForTesting: () => {
    telemetryScheduler.resetForTesting();
    resetCollectorStateForTesting();
  },
};
