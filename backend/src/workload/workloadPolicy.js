/**
 * PEDP Centralized Server-Side Workload Safety Policy (P4.1)
 *
 * Enforces deterministic upper bounds across VUs, RPS, test duration, stages,
 * concurrent runs, warm-up/cool-down, pacing, and think time.
 *
 * Environment-level policies may ONLY tighten platform limits — never weaken them.
 */

const { VALID_WORKLOAD_PATTERNS } = require('./workloadTypes');

function parsePositiveInt(val, fallback) {
  const n = Number.parseInt(val, 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function parsePositiveNum(val, fallback) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Reads live platform workload limits from environment variables with safe defaults.
 */
function getPlatformWorkloadPolicy(env = process.env) {
  return Object.freeze({
    maxVus: parsePositiveInt(env.PEDP_MAX_VUS, 200),
    maxRps: parsePositiveNum(env.PEDP_MAX_RPS, 500),
    maxTestDurationSeconds: parsePositiveInt(env.PEDP_MAX_TEST_DURATION_SECONDS, 3600),
    maxConcurrentRuns: parsePositiveInt(env.PEDP_MAX_CONCURRENT_RUNS, 1),
    maxStages: parsePositiveInt(env.PEDP_MAX_STAGES, 12),
    maxWarmUpSeconds: parsePositiveInt(env.PEDP_MAX_WARMUP_SECONDS, 600),
    maxCoolDownSeconds: parsePositiveInt(env.PEDP_MAX_COOLDOWN_SECONDS, 300),
    maxThinkTimeMs: parsePositiveInt(env.PEDP_MAX_THINK_TIME_MS, 30000),
    maxPacingMs: parsePositiveInt(env.PEDP_MAX_PACING_MS, 60000),
    allowedPatterns: Array.from(VALID_WORKLOAD_PATTERNS),
  });
}

function tightenPositiveNumber(platformMax, candidate) {
  if (candidate === undefined || candidate === null || candidate === '') return platformMax;
  const n = Number(candidate);
  if (!Number.isFinite(n) || n <= 0) return platformMax;
  return Math.min(platformMax, n);
}

function tightenPositiveInt(platformMax, candidate) {
  if (candidate === undefined || candidate === null || candidate === '') return platformMax;
  const n = Number.parseInt(candidate, 10);
  if (!Number.isInteger(n) || n <= 0) return platformMax;
  return Math.min(platformMax, n);
}

/**
 * Resolves the effective safety policy by intersecting platform policy with optional
 * application/environment-level restrictions. Restrictions can ONLY tighten limits.
 */
function resolveEffectiveWorkloadPolicy({
  platformPolicy = getPlatformWorkloadPolicy(),
  environmentPolicy = null,
  overrides = null,
} = {}) {
  const envPol = environmentPolicy && typeof environmentPolicy === 'object' ? environmentPolicy : {};
  const ov = overrides && typeof overrides === 'object' ? overrides : {};

  let allowedPatterns = [...platformPolicy.allowedPatterns];
  if (Array.isArray(envPol.allowedPatterns) && envPol.allowedPatterns.length > 0) {
    const envSet = new Set(envPol.allowedPatterns.map((p) => String(p).trim().toLowerCase()));
    allowedPatterns = allowedPatterns.filter((p) => envSet.has(p));
  }
  if (Array.isArray(ov.allowedPatterns) && ov.allowedPatterns.length > 0) {
    const ovSet = new Set(ov.allowedPatterns.map((p) => String(p).trim().toLowerCase()));
    allowedPatterns = allowedPatterns.filter((p) => ovSet.has(p));
  }

  const resolved = {
    maxVus: tightenPositiveInt(
      tightenPositiveInt(platformPolicy.maxVus, envPol.maxVus),
      ov.maxVus
    ),
    maxRps: tightenPositiveNumber(
      tightenPositiveNumber(platformPolicy.maxRps, envPol.maxRps),
      ov.maxRps
    ),
    maxTestDurationSeconds: tightenPositiveInt(
      tightenPositiveInt(platformPolicy.maxTestDurationSeconds, envPol.maxTestDurationSeconds),
      ov.maxTestDurationSeconds
    ),
    maxConcurrentRuns: tightenPositiveInt(
      tightenPositiveInt(platformPolicy.maxConcurrentRuns, envPol.maxConcurrentRuns),
      ov.maxConcurrentRuns
    ),
    maxStages: tightenPositiveInt(
      tightenPositiveInt(platformPolicy.maxStages, envPol.maxStages),
      ov.maxStages
    ),
    maxWarmUpSeconds: tightenPositiveInt(
      tightenPositiveInt(platformPolicy.maxWarmUpSeconds, envPol.maxWarmUpSeconds),
      ov.maxWarmUpSeconds
    ),
    maxCoolDownSeconds: tightenPositiveInt(
      tightenPositiveInt(platformPolicy.maxCoolDownSeconds, envPol.maxCoolDownSeconds),
      ov.maxCoolDownSeconds
    ),
    maxThinkTimeMs: tightenPositiveInt(
      tightenPositiveInt(platformPolicy.maxThinkTimeMs, envPol.maxThinkTimeMs),
      ov.maxThinkTimeMs
    ),
    maxPacingMs: tightenPositiveInt(
      tightenPositiveInt(platformPolicy.maxPacingMs, envPol.maxPacingMs),
      ov.maxPacingMs
    ),
    allowedPatterns,
    restrictedByEnvironment: Object.keys(envPol).length > 0,
  };

  return Object.freeze(resolved);
}

module.exports = {
  getPlatformWorkloadPolicy,
  resolveEffectiveWorkloadPolicy,
};
