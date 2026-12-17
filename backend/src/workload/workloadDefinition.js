/**
 * PEDP Immutable Workload Definition Factory & Deterministic Hashing (P4.1)
 */

const crypto = require('crypto');
const {
  WORKLOAD_PATTERNS,
  LOAD_MODELS,
  EXECUTION_ENGINES,
} = require('./workloadTypes');
const { assertValidWorkloadForTarget } = require('./workloadValidator');

function stableStringify(obj) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) return `[${obj.map(stableStringify).join(',')}]`;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

function computeWorkloadHash(normalized) {
  const canonicalCore = {
    pattern: normalized.pattern,
    loadModel: normalized.loadModel,
    executionEngine: normalized.executionEngine,
    virtualUsers: normalized.virtualUsers,
    targetRps: normalized.targetRps,
    concurrencyLimit: normalized.concurrencyLimit,
    rampUpSeconds: normalized.rampUpSeconds,
    durationSeconds: normalized.durationSeconds,
    warmUpSeconds: normalized.warmUpSeconds,
    coolDownSeconds: normalized.coolDownSeconds,
    pacingMs: normalized.pacingMs,
    thinkTimeMs: normalized.thinkTimeMs,
    stageExecutionMode: normalized.stageExecutionMode,
    stages: (normalized.stages || []).map((s) => ({
      stageId: s.stageId,
      name: s.name,
      executionOrder: s.executionOrder,
      durationSeconds: s.durationSeconds,
      rampUpSeconds: s.rampUpSeconds,
      targetVus: s.targetVus,
      targetRps: s.targetRps,
      pacingMs: s.pacingMs,
      thinkTimeMs: s.thinkTimeMs,
    })),
    journeyRefs: normalized.journeyRefs || [],
    datasetRefs: normalized.datasetRefs || [],
  };
  return crypto.createHash('sha256').update(stableStringify(canonicalCore), 'utf8').digest('hex');
}

function generateWorkloadKey(name) {
  const slug =
    String(name || 'workload')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'workload';
  return `wl-${slug}-${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * Creates a validated, immutable WorkloadDefinition object with a deterministic SHA-256 hash.
 */
function createWorkloadDefinition(rawInput, validationOptions = {}) {
  const { normalized, effectivePolicy, warnings } = assertValidWorkloadForTarget(
    rawInput,
    validationOptions
  );
  const definitionHash = computeWorkloadHash(normalized);

  const definition = {
    workloadId: normalized.workloadId || generateWorkloadKey(normalized.name),
    applicationId: normalized.applicationId,
    environmentId: normalized.environmentId,
    name: normalized.name,
    description: normalized.description,
    pattern: normalized.pattern,
    loadModel: normalized.loadModel,
    executionEngine: normalized.executionEngine,
    virtualUsers: normalized.virtualUsers,
    targetRps: normalized.targetRps,
    concurrencyLimit: normalized.concurrencyLimit,
    rampUpSeconds: normalized.rampUpSeconds,
    durationSeconds: normalized.durationSeconds,
    warmUpSeconds: normalized.warmUpSeconds,
    coolDownSeconds: normalized.coolDownSeconds,
    totalExecutionDurationSeconds: normalized.totalExecutionDurationSeconds,
    pacingMs: normalized.pacingMs,
    thinkTimeMs: normalized.thinkTimeMs,
    stageExecutionMode: normalized.stageExecutionMode,
    stages: normalized.stages.map((s) => Object.freeze({ ...s })),
    journeyRefs: [...normalized.journeyRefs],
    datasetRefs: [...normalized.datasetRefs],
    policyOverrides: { ...normalized.policyOverrides },
    metadata: { ...normalized.metadata },
    definitionHash,
  };

  return {
    definition: Object.freeze(definition),
    effectivePolicy,
    warnings,
  };
}

/**
 * Maps any of PEDP's 6 built-in scenarios (smoke, load, stress, spike, endurance, billing-workflow)
 * into a first-class engine-independent WorkloadDefinition for execution contracts.
 */
function buildWorkloadFromPredefinedScenario({
  scenario,
  users,
  rampUp,
  duration,
  thinkTimeMs,
  weights,
  safetyGuard,
  applicationId = 'sample-billing',
  environmentId = 'sample-billing-default',
  environmentPolicy = null,
}) {
  const patternMap = {
    smoke: WORKLOAD_PATTERNS.SMOKE,
    load: WORKLOAD_PATTERNS.LOAD,
    stress: WORKLOAD_PATTERNS.STRESS,
    spike: WORKLOAD_PATTERNS.SPIKE,
    endurance: WORKLOAD_PATTERNS.ENDURANCE,
    'billing-workflow': WORKLOAD_PATTERNS.LOAD,
  };

  const { definition, effectivePolicy, warnings } = createWorkloadDefinition(
    {
      workloadId: `scenario-${scenario.id}`,
      applicationId,
      environmentId,
      name: scenario.name || `Scenario: ${scenario.id}`,
      description: scenario.description || '',
      pattern: patternMap[scenario.id] || WORKLOAD_PATTERNS.CUSTOM,
      loadModel: LOAD_MODELS.VU_DRIVEN,
      executionEngine: EXECUTION_ENGINES.JMETER,
      virtualUsers: users,
      rampUpSeconds: rampUp,
      durationSeconds: duration,
      warmUpSeconds: 0,
      coolDownSeconds: 0,
      pacingMs: 0,
      thinkTimeMs,
      metadata: {
        predefinedScenario: scenario.id,
        weights: weights || {},
        ...(safetyGuard && Object.keys(safetyGuard).length > 0 ? { safetyGuard } : {}),
      },
    },
    { environmentPolicy, requireName: true }
  );

  return { definition, effectivePolicy, warnings };
}

module.exports = {
  stableStringify,
  computeWorkloadHash,
  generateWorkloadKey,
  createWorkloadDefinition,
  buildWorkloadFromPredefinedScenario,
};
