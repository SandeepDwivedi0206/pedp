/**
 * PEDP Engine-Independent Execution Contract (P4.1)
 *
 * Bridges:
 *   Application -> Environment -> Workload -> Journey -> Execution Contract -> Durable Queue -> Engine Adapter
 *
 * Keeps JMeter-specific translation (JMX XML, properties, JVM flags) strictly inside jmeterAdapter.js.
 * Never embeds decrypted credentials or secret values.
 */

const crypto = require('crypto');
const { ValidationError } = require('../utils/errors');
const { validateTargetUrl } = require('../security/targetPolicy');
const {
  EXECUTION_CONTRACT_SCHEMA_VERSION,
  EXECUTABLE_ENGINES,
} = require('./workloadTypes');

function buildExecutionContract({
  runId,
  application,
  environment,
  workloadDefinition,
  workloadVersion = 1,
  workloadDefinitionDbId = null,
  journeys = [],
  datasets = [],
  effectivePolicy,
  executionMetadata = {},
}) {
  if (!application?.id) {
    throw new ValidationError('ExecutionContract requires application.id');
  }
  if (!environment?.baseUrl) {
    throw new ValidationError('ExecutionContract requires environment.baseUrl');
  }
  if (!workloadDefinition) {
    throw new ValidationError('ExecutionContract requires workloadDefinition');
  }

  // Re-verify P1 target URL policy deterministically before sealing contract
  const targetValidation = validateTargetUrl(environment.baseUrl, {
    isBuiltIn: Boolean(application.builtIn),
  });

  const engineName = workloadDefinition.executionEngine;
  if (!EXECUTABLE_ENGINES.has(engineName)) {
    throw new ValidationError(
      `ExecutionContract engine '${engineName}' is not executable in this runtime`
    );
  }

  const contract = {
    contractId: `ctr-${crypto.randomBytes(6).toString('hex')}`,
    schemaVersion: EXECUTION_CONTRACT_SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    application: {
      id: application.id,
      name: application.name,
      builtIn: Boolean(application.builtIn),
    },
    environment: {
      id: environment.id || `${application.id}-default`,
      name: environment.name || 'default',
      baseUrl: environment.baseUrl,
      healthPath: environment.healthPath || '/health',
    },
    workload: {
      workloadId: workloadDefinition.workloadId,
      workloadDefinitionDbId,
      versionNumber: workloadVersion,
      definitionHash: workloadDefinition.definitionHash,
      name: workloadDefinition.name,
      pattern: workloadDefinition.pattern,
      loadModel: workloadDefinition.loadModel,
      virtualUsers: workloadDefinition.virtualUsers,
      targetRps: workloadDefinition.targetRps,
      concurrencyLimit: workloadDefinition.concurrencyLimit,
      rampUpSeconds: workloadDefinition.rampUpSeconds,
      durationSeconds: workloadDefinition.durationSeconds,
      warmUpSeconds: workloadDefinition.warmUpSeconds,
      coolDownSeconds: workloadDefinition.coolDownSeconds,
      totalExecutionDurationSeconds: workloadDefinition.totalExecutionDurationSeconds,
      pacingMs: workloadDefinition.pacingMs,
      thinkTimeMs: workloadDefinition.thinkTimeMs,
      stageExecutionMode: workloadDefinition.stageExecutionMode,
      stages: workloadDefinition.stages || [],
      metadata: workloadDefinition.metadata || {},
    },
    journeys: journeys.map((j) => ({
      journeyKey: j.journeyKey,
      versionNumber: j.versionNumber || 1,
      name: j.name,
      weight: j.weight ?? 100,
      stepCount: Array.isArray(j.steps) ? j.steps.length : 0,
    })),
    datasets: datasets.map((d) => ({
      datasetKey: d.datasetKey,
      versionNumber: d.versionNumber || 1,
      name: d.name,
      format: d.format || 'csv',
      sharingMode: d.sharingMode || 'shared',
      recycleOnEof: d.recycleOnEof !== false,
    })),
    targetAuthorization: {
      validatedAt: new Date().toISOString(),
      policyStatus: 'authorized',
      normalizedOrigin: targetValidation.parsedUrl.origin,
      isBuiltIn: Boolean(application.builtIn),
      requiresEgressProxy: true,
      redirectPolicy: 'block',
    },
    executionLimits: {
      maxVus: effectivePolicy.maxVus,
      maxRps: effectivePolicy.maxRps,
      maxTestDurationSeconds: effectivePolicy.maxTestDurationSeconds,
      maxConcurrentRuns: effectivePolicy.maxConcurrentRuns,
      maxStages: effectivePolicy.maxStages,
      restrictedByEnvironment: Boolean(effectivePolicy.restrictedByEnvironment),
    },
    engine: {
      name: engineName,
      adapterContract: 'jmeter-adapter-v1',
    },
    executionMetadata: {
      runId: runId || null,
      scenario: executionMetadata.scenario || workloadDefinition.pattern,
      triggeredBy: executionMetadata.triggeredBy || 'dashboard-admin',
      correlationId: executionMetadata.correlationId || null,
      idempotencyKey: executionMetadata.idempotencyKey || null,
    },
  };

  assertValidExecutionContract(contract);
  return Object.freeze(contract);
}

function assertValidExecutionContract(contract) {
  const errors = [];
  if (!contract || typeof contract !== 'object') {
    throw new ValidationError('ExecutionContract must be an object');
  }
  if (contract.schemaVersion !== EXECUTION_CONTRACT_SCHEMA_VERSION) {
    errors.push(`Unsupported ExecutionContract schemaVersion '${contract.schemaVersion}'`);
  }
  if (!contract.application?.id) errors.push('Missing application.id');
  if (!contract.environment?.id || !contract.environment?.baseUrl) {
    errors.push('Missing environment.id or environment.baseUrl');
  }
  if (!contract.workload?.workloadId || !contract.workload?.definitionHash) {
    errors.push('Missing workload.workloadId or workload.definitionHash');
  }
  if (contract.targetAuthorization?.policyStatus !== 'authorized' || !contract.targetAuthorization?.requiresEgressProxy) {
    errors.push('ExecutionContract must carry verified targetAuthorization with requiresEgressProxy=true');
  }
  if (!EXECUTABLE_ENGINES.has(contract.engine?.name)) {
    errors.push(`Engine '${contract.engine?.name}' is not executable`);
  }
  if (errors.length > 0) {
    throw new ValidationError('Invalid ExecutionContract', errors);
  }
  return true;
}

module.exports = {
  buildExecutionContract,
  assertValidExecutionContract,
};
