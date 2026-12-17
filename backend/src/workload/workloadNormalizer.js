/**
 * PEDP Workload Normalizer (P4.1)
 *
 * Canonicalizes raw API / scenario workload payloads into a consistent,
 * engine-independent structure WITHOUT silently stripping conflicting fields
 * (so workloadValidator.js can surface clear, deterministic validation errors).
 */

const {
  WORKLOAD_PATTERNS,
  LOAD_MODELS,
  STAGE_EXECUTION_MODES,
  EXECUTION_ENGINES,
} = require('./workloadTypes');

function parseOptionalNumber(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isNaN(n) ? val : n; // Keep invalid value intact so validator reports it cleanly
}

function normalizeStage(rawStage = {}, index = 0) {
  const orderCandidate =
    rawStage.executionOrder ?? rawStage.order ?? index + 1;
  const stageId = String(
    rawStage.stageId ?? rawStage.stageKey ?? rawStage.id ?? `stage-${index + 1}`
  ).trim();
  const name = String(rawStage.name ?? `Stage ${index + 1}`).trim();

  return {
    stageId,
    name,
    executionOrder: parseOptionalNumber(orderCandidate),
    durationSeconds: parseOptionalNumber(rawStage.durationSeconds ?? rawStage.duration),
    rampUpSeconds: parseOptionalNumber(rawStage.rampUpSeconds ?? rawStage.rampUp ?? 0),
    targetVus: parseOptionalNumber(
      rawStage.targetVus ?? rawStage.targetVirtualUsers ?? rawStage.virtualUsers ?? rawStage.users
    ),
    targetRps: parseOptionalNumber(rawStage.targetRps ?? rawStage.rps),
    pacingMs: parseOptionalNumber(rawStage.pacingMs ?? rawStage.pacing),
    thinkTimeMs: parseOptionalNumber(rawStage.thinkTimeMs ?? rawStage.thinkTime),
    metadata:
      rawStage.metadata && typeof rawStage.metadata === 'object' && !Array.isArray(rawStage.metadata)
        ? rawStage.metadata
        : {},
  };
}

function inferLoadModel(raw = {}, normalizedStages = []) {
  if (raw.loadModel !== undefined && raw.loadModel !== null && raw.loadModel !== '') {
    return String(raw.loadModel).trim().toLowerCase();
  }
  const hasTopVu = raw.virtualUsers !== undefined || raw.users !== undefined;
  const hasTopRps = raw.targetRps !== undefined || raw.rps !== undefined;
  const hasStageVu = normalizedStages.some((s) => s.targetVus !== null);
  const hasStageRps = normalizedStages.some((s) => s.targetRps !== null);

  if ((hasTopRps || hasStageRps) && !(hasTopVu || hasStageVu)) {
    return LOAD_MODELS.RPS_DRIVEN;
  }
  return LOAD_MODELS.VU_DRIVEN;
}

function normalizeWorkloadInput(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {};

  const rawStages = Array.isArray(input.stages) ? input.stages : [];
  const stages = rawStages.map((st, idx) => normalizeStage(st, idx));
  // Sort stages by numeric executionOrder only when all orders are finite numbers
  if (stages.length > 1 && stages.every((s) => typeof s.executionOrder === 'number' && Number.isFinite(s.executionOrder))) {
    stages.sort((a, b) => a.executionOrder - b.executionOrder);
  }

  const pattern = String(input.pattern || WORKLOAD_PATTERNS.LOAD).trim().toLowerCase();
  const loadModel = inferLoadModel(input, stages);

  const virtualUsers = parseOptionalNumber(input.virtualUsers ?? input.users);
  const targetRps = parseOptionalNumber(input.targetRps ?? input.rps);
  const concurrencyLimit = parseOptionalNumber(
    input.concurrencyLimit ?? input.maxConcurrentUsers
  );

  const warmUpSeconds = parseOptionalNumber(input.warmUpSeconds ?? input.warmUp ?? 0);
  const coolDownSeconds = parseOptionalNumber(input.coolDownSeconds ?? input.coolDown ?? 0);
  const rampUpSeconds = parseOptionalNumber(input.rampUpSeconds ?? input.rampUp ?? 0);
  const pacingMs = parseOptionalNumber(input.pacingMs ?? input.pacing ?? 0);
  const thinkTimeMs = parseOptionalNumber(input.thinkTimeMs ?? input.thinkTime ?? 0);

  const explicitDuration = parseOptionalNumber(input.durationSeconds ?? input.duration);
  const stagesDurationSum =
    stages.length > 0 && stages.every((s) => typeof s.durationSeconds === 'number' && Number.isFinite(s.durationSeconds))
      ? stages.reduce((acc, s) => acc + s.durationSeconds, 0)
      : null;

  const durationSeconds =
    explicitDuration !== null ? explicitDuration : stagesDurationSum;

  const totalExecutionDurationSeconds =
    typeof durationSeconds === 'number' &&
    Number.isFinite(durationSeconds) &&
    typeof warmUpSeconds === 'number' &&
    Number.isFinite(warmUpSeconds) &&
    typeof coolDownSeconds === 'number' &&
    Number.isFinite(coolDownSeconds)
      ? durationSeconds + warmUpSeconds + coolDownSeconds
      : null;

  const executionEngine = String(
    input.executionEngine || input.engine || EXECUTION_ENGINES.JMETER
  ).trim();

  const stageExecutionMode = String(
    input.stageExecutionMode || STAGE_EXECUTION_MODES.SEQUENTIAL
  )
    .trim()
    .toLowerCase();

  const journeyRefs = Array.isArray(input.journeyRefs)
    ? input.journeyRefs.map((r) => String(r).trim()).filter(Boolean)
    : [];

  const datasetRefs = Array.isArray(input.datasetRefs)
    ? input.datasetRefs.map((r) => String(r).trim()).filter(Boolean)
    : [];

  return {
    workloadId: input.workloadId ? String(input.workloadId).trim() : null,
    applicationId: input.applicationId ? String(input.applicationId).trim() : null,
    environmentId: input.environmentId ? String(input.environmentId).trim() : null,
    name: input.name !== undefined ? String(input.name).trim() : '',
    description: input.description !== undefined ? String(input.description).trim().slice(0, 400) : '',
    pattern,
    loadModel,
    executionEngine,
    virtualUsers,
    targetRps,
    concurrencyLimit,
    rampUpSeconds,
    durationSeconds,
    explicitDurationProvided: explicitDuration !== null,
    stagesDurationSum,
    warmUpSeconds,
    coolDownSeconds,
    totalExecutionDurationSeconds,
    pacingMs,
    thinkTimeMs,
    stageExecutionMode,
    stages,
    journeyRefs,
    datasetRefs,
    policyOverrides:
      input.policyOverrides && typeof input.policyOverrides === 'object' && !Array.isArray(input.policyOverrides)
        ? input.policyOverrides
        : {},
    metadata:
      input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
        ? input.metadata
        : {},
  };
}

module.exports = {
  normalizeStage,
  normalizeWorkloadInput,
};
