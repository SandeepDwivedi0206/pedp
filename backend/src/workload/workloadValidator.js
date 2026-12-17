/**
 * PEDP Deterministic Workload Validator (P4.1)
 *
 * Validates workload definitions against structural rules, VU vs. RPS conflict rules,
 * stage integrity rules, platform safety limits, environment-level restrictions,
 * and P1 target authorization policy.
 */

const { ValidationError } = require('../utils/errors');
const { validateTargetUrl } = require('../security/targetPolicy');
const {
  VALID_WORKLOAD_PATTERNS,
  LOAD_MODELS,
  VALID_LOAD_MODELS,
  VALID_STAGE_EXECUTION_MODES,
  EXECUTABLE_ENGINES,
} = require('./workloadTypes');
const {
  getPlatformWorkloadPolicy,
  resolveEffectiveWorkloadPolicy,
} = require('./workloadPolicy');
const { normalizeWorkloadInput } = require('./workloadNormalizer');

function isPositiveInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1;
}

function isNonNegativeInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function isPositiveFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

/**
 * Validates a workload definition deterministically without side effects.
 * Returns { valid, errors, warnings, effectivePolicy, normalized }.
 */
function validateWorkloadDefinition(
  rawInput,
  {
    platformPolicy = getPlatformWorkloadPolicy(),
    environmentPolicy = null,
    requireName = true,
    requireApplicationId = false,
  } = {}
) {
  const normalized = normalizeWorkloadInput(rawInput);
  const effectivePolicy = resolveEffectiveWorkloadPolicy({
    platformPolicy,
    environmentPolicy,
    overrides: normalized.policyOverrides,
  });

  const errors = [];
  const warnings = [];

  if (requireName && (!normalized.name || normalized.name.length < 2 || normalized.name.length > 120)) {
    errors.push('name must be between 2 and 120 characters');
  }
  if (requireApplicationId && !normalized.applicationId) {
    errors.push('applicationId is required');
  }

  // Pattern validation + environment pattern allowlist
  if (!VALID_WORKLOAD_PATTERNS.has(normalized.pattern)) {
    errors.push(
      `pattern '${normalized.pattern}' is invalid. Allowed: ${Array.from(VALID_WORKLOAD_PATTERNS).join(', ')}`
    );
  } else if (!effectivePolicy.allowedPatterns.includes(normalized.pattern)) {
    errors.push(
      `pattern '${normalized.pattern}' is prohibited by environment/platform workload policy (allowed: ${effectivePolicy.allowedPatterns.join(', ')})`
    );
  }

  // Load model validation
  if (!VALID_LOAD_MODELS.has(normalized.loadModel)) {
    errors.push(`loadModel '${normalized.loadModel}' is invalid. Allowed: vu, rps`);
  }

  // Execution engine validation (k6 execution is intentionally disabled in P4.1)
  if (!EXECUTABLE_ENGINES.has(normalized.executionEngine)) {
    errors.push(
      `executionEngine '${normalized.executionEngine}' is not executable in P4.1. Allowed executable engines: ${Array.from(EXECUTABLE_ENGINES).join(', ')}`
    );
  }

  // Stage execution mode
  if (!VALID_STAGE_EXECUTION_MODES.has(normalized.stageExecutionMode)) {
    errors.push(
      `stageExecutionMode '${normalized.stageExecutionMode}' is invalid. Supported: sequential`
    );
  }

  // Non-negative timing fields
  if (!isNonNegativeInt(normalized.rampUpSeconds)) {
    errors.push('rampUpSeconds must be a non-negative integer');
  }
  if (!isNonNegativeInt(normalized.warmUpSeconds) || normalized.warmUpSeconds > effectivePolicy.maxWarmUpSeconds) {
    errors.push(`warmUpSeconds must be an integer between 0 and ${effectivePolicy.maxWarmUpSeconds}`);
  }
  if (!isNonNegativeInt(normalized.coolDownSeconds) || normalized.coolDownSeconds > effectivePolicy.maxCoolDownSeconds) {
    errors.push(`coolDownSeconds must be an integer between 0 and ${effectivePolicy.maxCoolDownSeconds}`);
  }
  if (!isNonNegativeInt(normalized.pacingMs) || normalized.pacingMs > effectivePolicy.maxPacingMs) {
    errors.push(`pacingMs must be an integer between 0 and ${effectivePolicy.maxPacingMs}`);
  }
  if (!isNonNegativeInt(normalized.thinkTimeMs) || normalized.thinkTimeMs > effectivePolicy.maxThinkTimeMs) {
    errors.push(`thinkTimeMs must be an integer between 0 and ${effectivePolicy.maxThinkTimeMs}`);
  }

  // Concurrency limit check (valid for both models; mandatory ceiling check for RPS open model)
  if (normalized.concurrencyLimit !== null) {
    if (!isPositiveInt(normalized.concurrencyLimit) || normalized.concurrencyLimit > effectivePolicy.maxVus) {
      errors.push(`concurrencyLimit must be an integer between 1 and ${effectivePolicy.maxVus}`);
    }
  }

  // Explicit conflict detection between VU-driven and RPS-driven models
  if (normalized.virtualUsers !== null && normalized.targetRps !== null) {
    errors.push(
      'Conflicting workload configuration: cannot specify both virtualUsers (VU-driven) and targetRps (RPS-driven). Use loadModel="rps" with concurrencyLimit for an arrival-rate ceiling, or loadModel="vu" with virtualUsers.'
    );
  }

  const hasStages = normalized.stages.length > 0;

  if (normalized.loadModel === LOAD_MODELS.VU_DRIVEN) {
    if (normalized.targetRps !== null) {
      errors.push('Conflicting workload configuration: targetRps is not permitted when loadModel is "vu"');
    }
    if (!hasStages && normalized.virtualUsers === null) {
      errors.push('virtualUsers is required for VU-driven workloads without stages');
    }
    if (normalized.virtualUsers !== null) {
      if (!isPositiveInt(normalized.virtualUsers) || normalized.virtualUsers > effectivePolicy.maxVus) {
        errors.push(`virtualUsers must be an integer between 1 and ${effectivePolicy.maxVus}`);
      }
      if (normalized.concurrencyLimit !== null && normalized.virtualUsers > normalized.concurrencyLimit) {
        errors.push(
          `virtualUsers (${normalized.virtualUsers}) cannot exceed concurrencyLimit (${normalized.concurrencyLimit})`
        );
      }
    }
  } else if (normalized.loadModel === LOAD_MODELS.RPS_DRIVEN) {
    if (normalized.virtualUsers !== null) {
      errors.push(
        'Conflicting workload configuration: virtualUsers is not permitted when loadModel is "rps"; use concurrencyLimit to bound concurrent threads'
      );
    }
    if (!hasStages && normalized.targetRps === null) {
      errors.push('targetRps is required for RPS-driven workloads without stages');
    }
    if (normalized.targetRps !== null) {
      if (!isPositiveFiniteNumber(normalized.targetRps) || normalized.targetRps > effectivePolicy.maxRps) {
        errors.push(`targetRps must be a finite number > 0 and <= ${effectivePolicy.maxRps}`);
      }
    }
    if (normalized.concurrencyLimit === null) {
      warnings.push(
        `No concurrencyLimit specified for RPS-driven workload; execution engine will default ceiling to policy maxVus (${effectivePolicy.maxVus})`
      );
    }
  }

  // Duration & stage validation
  if (hasStages) {
    if (normalized.stages.length > effectivePolicy.maxStages) {
      errors.push(`stages count (${normalized.stages.length}) exceeds policy limit (${effectivePolicy.maxStages})`);
    }

    const seenStageIds = new Set();
    const seenOrders = new Set();

    for (let i = 0; i < normalized.stages.length; i += 1) {
      const st = normalized.stages[i];
      const prefix = `stages[${i}] (${st.stageId || 'unnamed'})`;

      if (!st.stageId || !/^[a-zA-Z0-9_-]{1,64}$/.test(st.stageId)) {
        errors.push(`${prefix}: stageId must be 1–64 alphanumeric/hyphen/underscore characters`);
      } else if (seenStageIds.has(st.stageId)) {
        errors.push(`${prefix}: duplicate stageId '${st.stageId}'`);
      } else {
        seenStageIds.add(st.stageId);
      }

      if (!st.name || st.name.length > 120) {
        errors.push(`${prefix}: name must be between 1 and 120 characters`);
      }

      if (!isPositiveInt(st.executionOrder)) {
        errors.push(`${prefix}: executionOrder must be a positive integer`);
      } else if (seenOrders.has(st.executionOrder)) {
        errors.push(`${prefix}: duplicate executionOrder ${st.executionOrder}`);
      } else {
        seenOrders.add(st.executionOrder);
      }

      if (!isPositiveInt(st.durationSeconds) || st.durationSeconds > effectivePolicy.maxTestDurationSeconds) {
        errors.push(
          `${prefix}: durationSeconds must be an integer between 1 and ${effectivePolicy.maxTestDurationSeconds}`
        );
      }
      if (!isNonNegativeInt(st.rampUpSeconds)) {
        errors.push(`${prefix}: rampUpSeconds must be a non-negative integer`);
      } else if (isPositiveInt(st.durationSeconds) && st.rampUpSeconds > st.durationSeconds) {
        errors.push(`${prefix}: rampUpSeconds (${st.rampUpSeconds}) cannot exceed stage durationSeconds (${st.durationSeconds})`);
      }

      if (st.pacingMs !== null && (!isNonNegativeInt(st.pacingMs) || st.pacingMs > effectivePolicy.maxPacingMs)) {
        errors.push(`${prefix}: pacingMs must be an integer between 0 and ${effectivePolicy.maxPacingMs}`);
      }
      if (st.thinkTimeMs !== null && (!isNonNegativeInt(st.thinkTimeMs) || st.thinkTimeMs > effectivePolicy.maxThinkTimeMs)) {
        errors.push(`${prefix}: thinkTimeMs must be an integer between 0 and ${effectivePolicy.maxThinkTimeMs}`);
      }

      // Stage load model conflict checks
      if (st.targetVus !== null && st.targetRps !== null) {
        errors.push(`${prefix}: conflicting stage targets — cannot specify both targetVus and targetRps`);
      } else if (normalized.loadModel === LOAD_MODELS.VU_DRIVEN) {
        if (st.targetRps !== null) {
          errors.push(`${prefix}: targetRps is incompatible with VU-driven workload`);
        }
        if (!isPositiveInt(st.targetVus) || st.targetVus > effectivePolicy.maxVus) {
          errors.push(`${prefix}: targetVus must be an integer between 1 and ${effectivePolicy.maxVus}`);
        }
        if (normalized.concurrencyLimit !== null && isPositiveInt(st.targetVus) && st.targetVus > normalized.concurrencyLimit) {
          errors.push(`${prefix}: targetVus (${st.targetVus}) exceeds workload concurrencyLimit (${normalized.concurrencyLimit})`);
        }
      } else if (normalized.loadModel === LOAD_MODELS.RPS_DRIVEN) {
        if (st.targetVus !== null) {
          errors.push(`${prefix}: targetVus is incompatible with RPS-driven workload`);
        }
        if (!isPositiveFiniteNumber(st.targetRps) || st.targetRps > effectivePolicy.maxRps) {
          errors.push(`${prefix}: targetRps must be a finite number > 0 and <= ${effectivePolicy.maxRps}`);
        }
      }
    }

    if (
      normalized.explicitDurationProvided &&
      normalized.stagesDurationSum !== null &&
      normalized.durationSeconds !== normalized.stagesDurationSum
    ) {
      errors.push(
        `Conflicting durationSeconds (${normalized.durationSeconds}) does not match sum of stage durations (${normalized.stagesDurationSum})`
      );
    }
  } else {
    if (!isPositiveInt(normalized.durationSeconds) || normalized.durationSeconds > effectivePolicy.maxTestDurationSeconds) {
      errors.push(
        `durationSeconds must be an integer between 1 and ${effectivePolicy.maxTestDurationSeconds}`
      );
    }
    if (
      isNonNegativeInt(normalized.rampUpSeconds) &&
      isPositiveInt(normalized.durationSeconds) &&
      normalized.rampUpSeconds > normalized.durationSeconds
    ) {
      warnings.push(
        `rampUpSeconds (${normalized.rampUpSeconds}) exceeds durationSeconds (${normalized.durationSeconds}); virtual users may not finish ramping before test end`
      );
    }
  }

  // Total execution duration (stages/duration + warm-up + cool-down) must respect platform & env cap
  if (
    normalized.totalExecutionDurationSeconds !== null &&
    normalized.totalExecutionDurationSeconds > effectivePolicy.maxTestDurationSeconds
  ) {
    errors.push(
      `Total execution duration (${normalized.totalExecutionDurationSeconds}s including warm-up and cool-down) exceeds policy limit (${effectivePolicy.maxTestDurationSeconds}s)`
    );
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    effectivePolicy,
    normalized,
  };
}

/**
 * Validates both the workload definition AND P1 target authorization synchronously.
 * Throws 403 for unauthorized targets and 400 ValidationError for invalid workloads.
 */
function assertValidWorkloadForTarget(rawWorkload, { targetBaseUrl = null, isBuiltIn = false, ...opts } = {}) {
  if (targetBaseUrl) {
    validateTargetUrl(targetBaseUrl, { isBuiltIn: Boolean(isBuiltIn) });
  }
  const result = validateWorkloadDefinition(rawWorkload, opts);
  if (!result.valid) {
    throw new ValidationError('Invalid workload definition', result.errors);
  }
  return result;
}

module.exports = {
  validateWorkloadDefinition,
  assertValidWorkloadForTarget,
};
