/**
 * PEDP Engine-Independent User Journey Definition & Validator (P4.1 + P4.2)
 *
 * Journeys model ordered business workflows (http_request, think_time, assertion)
 * with safe {{param}} references, JSONPath / header correlation extractors, and
 * status / JSON assertions.
 *
 * Hard Security Invariants:
 *   - No shell commands, arbitrary scripts, Groovy, or JavaScript execution.
 *   - No inline credentials or sensitive authorization headers.
 *   - Relative paths only ('/...') so a step can NEVER override the P1 target host.
 *   - Blocks JMeter function injection (${__groovy(...)}, ${__jexl3(...)}, etc.).
 */

const crypto = require('crypto');
const { ValidationError } = require('../utils/errors');
const {
  JOURNEY_STEP_TYPES,
  VALID_JOURNEY_STEP_TYPES,
  ALLOWED_HTTP_METHODS,
} = require('./workloadTypes');

const SENSITIVE_HEADER_REGEX = /(authorization|api[-_]?key|token|secret|cookie|password|credential|x-auth)/i;
const DYNAMIC_CORRELATION_HEADER_VALUE_REGEX = /^(Bearer\s+)?\{\{[a-zA-Z_][a-zA-Z0-9_]{0,63}\}\}$/;
const SAFE_PARAM_NAME_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
const TEMPLATE_PLACEHOLDER_REGEX = /\{\{([^}]*)\}\}/g;
const JMETER_FUNC_INJECTION_REGEX = /\$\{\s*__/;
const SAFE_HEADER_NAME_REGEX = /^[a-zA-Z0-9-]{1,64}$/;
const SAFE_JSONPATH_REGEX = /^\$(\.[a-zA-Z0-9_*_-]+|\[\d+\]|\[\*\]|\['[^']+'\])+$/;

const VALID_EXTRACTOR_SOURCES = new Set(['json_path', 'header']);
const VALID_ASSERTION_TYPES = new Set(['status_code', 'json_path']);

function generateJourneyKey(name) {
  const slug =
    String(name || 'journey')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'journey';
  return `jrn-${slug}-${crypto.randomBytes(3).toString('hex')}`;
}

function validateTemplateString(value, fieldLabel, errors) {
  if (typeof value !== 'string') return [];
  const referencedParams = [];

  if (JMETER_FUNC_INJECTION_REGEX.test(value)) {
    errors.push(`${fieldLabel}: JMeter function/script syntax '\${__...}' is prohibited; use safe '{{variableName}}' placeholders`);
    return referencedParams;
  }

  let match;
  TEMPLATE_PLACEHOLDER_REGEX.lastIndex = 0;
  while ((match = TEMPLATE_PLACEHOLDER_REGEX.exec(value)) !== null) {
    const varName = match[1].trim();
    if (!SAFE_PARAM_NAME_REGEX.test(varName)) {
      errors.push(
        `${fieldLabel}: invalid parameter reference '{{${match[1]}}}' (must match ^[a-zA-Z_][a-zA-Z0-9_]{0,63}$)`
      );
    } else {
      referencedParams.push(varName);
    }
  }
  return referencedParams;
}

function validateExtractors(rawExtractors, prefix, errors) {
  if (!Array.isArray(rawExtractors)) {
    if (rawExtractors !== undefined && rawExtractors !== null) {
      errors.push(`${prefix}: extractors must be an array`);
    }
    return [];
  }
  if (rawExtractors.length > 20) {
    errors.push(`${prefix}: cannot define more than 20 extractors on a single step`);
  }

  const seenVars = new Set();
  const normalized = [];

  rawExtractors.forEach((ext, i) => {
    const ep = `${prefix}.extractors[${i}]`;
    const source = String(ext?.source || ext?.type || '').trim().toLowerCase();
    const variableName = String(ext?.variableName || ext?.targetVariable || '').trim();
    const expression = String(ext?.expression || ext?.path || ext?.headerName || '').trim();
    const required = ext?.required !== false;
    const defaultValue = ext?.defaultValue !== undefined && ext?.defaultValue !== null
      ? String(ext.defaultValue)
      : '__PEDP_EXTRACT_MISSING__';

    if (!VALID_EXTRACTOR_SOURCES.has(source)) {
      errors.push(`${ep}: source '${source}' is invalid. Supported: json_path, header`);
    }
    if (!SAFE_PARAM_NAME_REGEX.test(variableName)) {
      errors.push(`${ep}: variableName '${variableName}' must match ^[a-zA-Z_][a-zA-Z0-9_]{0,63}$`);
    } else if (seenVars.has(variableName)) {
      errors.push(`${ep}: duplicate extracted variableName '${variableName}'`);
    } else {
      seenVars.add(variableName);
    }

    if (source === 'json_path') {
      if (!expression || !SAFE_JSONPATH_REGEX.test(expression)) {
        errors.push(`${ep}: invalid JSONPath expression '${expression}' (expected e.g. '$.token' or '$.data.items[0].id')`);
      }
    } else if (source === 'header') {
      if (!expression || !SAFE_HEADER_NAME_REGEX.test(expression)) {
        errors.push(`${ep}: invalid response header name '${expression}'`);
      }
    }

    if (JMETER_FUNC_INJECTION_REGEX.test(defaultValue)) {
      errors.push(`${ep}: defaultValue must not contain JMeter function syntax`);
    }

    normalized.push({
      source,
      variableName,
      expression,
      required,
      defaultValue: required ? '__PEDP_EXTRACT_MISSING__' : defaultValue,
    });
  });

  return normalized;
}

function validateAssertions(rawAssertions, prefix, errors) {
  if (!Array.isArray(rawAssertions)) {
    if (rawAssertions !== undefined && rawAssertions !== null) {
      errors.push(`${prefix}: assertions must be an array`);
    }
    return [];
  }
  if (rawAssertions.length > 20) {
    errors.push(`${prefix}: cannot define more than 20 assertions on a single step`);
  }

  return rawAssertions.map((asrt, i) => {
    const ap = `${prefix}.assertions[${i}]`;
    const type = String(asrt?.type || '').trim().toLowerCase();
    if (!VALID_ASSERTION_TYPES.has(type)) {
      errors.push(`${ap}: assertion type '${type}' is invalid. Supported: status_code, json_path`);
      return { type };
    }

    if (type === 'status_code') {
      const codes = Array.isArray(asrt.expectedCodes)
        ? asrt.expectedCodes.map(Number)
        : asrt.expectedCode !== undefined
          ? [Number(asrt.expectedCode)]
          : [];
      if (codes.length === 0 || codes.some((c) => !Number.isInteger(c) || c < 100 || c > 599)) {
        errors.push(`${ap}: expectedCodes must be a non-empty array of valid HTTP status codes (100–599)`);
      }
      return { type: 'status_code', expectedCodes: codes };
    }

    // json_path assertion
    const jsonPath = String(asrt.path || asrt.expression || '').trim();
    if (!jsonPath || !SAFE_JSONPATH_REGEX.test(jsonPath)) {
      errors.push(`${ap}: invalid JSONPath '${jsonPath}'`);
    }
    const existsOnly = Boolean(asrt.existsOnly || asrt.expectedValue === undefined);
    const expectedValue = existsOnly ? null : String(asrt.expectedValue);
    if (expectedValue !== null && JMETER_FUNC_INJECTION_REGEX.test(expectedValue)) {
      errors.push(`${ap}: expectedValue must not contain JMeter function syntax`);
    }
    return {
      type: 'json_path',
      path: jsonPath,
      existsOnly,
      expectedValue,
    };
  });
}

function computeJourneyHash(canonical) {
  const payload = {
    name: canonical.name,
    weight: canonical.weight,
    steps: canonical.steps.map((s) => ({
      stepKey: s.stepKey,
      name: s.name,
      executionOrder: s.executionOrder,
      stepType: s.stepType,
      httpMethod: s.httpMethod,
      requestPath: s.requestPath,
      queryParams: s.queryParams,
      headers: s.headers,
      payloadTemplate: s.payloadTemplate,
      expectedStatusCodes: s.expectedStatusCodes,
      timeoutMs: s.timeoutMs,
      thinkTimeMs: s.thinkTimeMs,
      assertions: s.assertions,
      extractors: s.extractors,
    })),
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * Validates and normalizes a journey definition deterministically.
 * Returns { valid, errors, journey, referencedParameters, extractedVariables }.
 */
function inspectJourneyDefinition(raw = {}) {
  const errors = [];
  const referencedParameters = new Set();
  const extractedVariables = new Set();

  const name = String(raw.name || '').trim();
  if (!name || name.length < 2 || name.length > 120) {
    errors.push('Journey name must be between 2 and 120 characters');
  }

  const rawKey = raw.journeyKey || raw.journeyId || null;
  if (rawKey !== null && !/^[a-zA-Z0-9_-]{3,64}$/.test(String(rawKey).trim())) {
    errors.push('journeyId must be 3–64 alphanumeric, hyphen, or underscore characters');
  }

  const weight = Number(raw.weight ?? 100);
  if (!Number.isInteger(weight) || weight < 1 || weight > 100) {
    errors.push('Journey weight must be an integer between 1 and 100');
  }

  const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
  if (rawSteps.length === 0) {
    errors.push('Journey must include at least one step');
  }
  if (rawSteps.length > 50) {
    errors.push('Journey cannot exceed 50 steps');
  }

  const seenKeys = new Set();
  const seenOrders = new Set();

  const steps = rawSteps.map((st, idx) => {
    const prefix = `steps[${idx}]`;
    const stepKey = String(st?.stepKey || st?.stepId || `step-${idx + 1}`).trim();
    const stepName = String(st?.name || `Step ${idx + 1}`).trim();
    const executionOrder = Number(st?.executionOrder ?? idx + 1);
    const stepType = String(st?.stepType || st?.type || JOURNEY_STEP_TYPES.HTTP_REQUEST)
      .trim()
      .toLowerCase();

    if (!stepKey || !/^[a-zA-Z0-9_-]{1,64}$/.test(stepKey)) {
      errors.push(`${prefix}: stepKey must be 1–64 alphanumeric/hyphen/underscore characters`);
    } else if (seenKeys.has(stepKey)) {
      errors.push(`${prefix}: duplicate stepKey '${stepKey}'`);
    } else {
      seenKeys.add(stepKey);
    }

    if (!stepName || stepName.length > 120) {
      errors.push(`${prefix}: step name must be between 1 and 120 characters`);
    }

    if (!Number.isInteger(executionOrder) || executionOrder < 1) {
      errors.push(`${prefix}: executionOrder must be a positive integer`);
    } else if (seenOrders.has(executionOrder)) {
      errors.push(`${prefix}: duplicate executionOrder ${executionOrder}`);
    } else {
      seenOrders.add(executionOrder);
    }

    if (!VALID_JOURNEY_STEP_TYPES.has(stepType)) {
      errors.push(
        `${prefix}: stepType '${stepType}' is not allowed. Permitted: ${Array.from(VALID_JOURNEY_STEP_TYPES).join(', ')}`
      );
    }

    let httpMethod = null;
    let requestPath = null;
    const queryParams = {};
    const headers = {};
    let payloadTemplate = null;
    let expectedStatusCodes = [200];
    let timeoutMs = 15000;
    let thinkTimeMs = null;
    let assertions = [];
    let extractors = [];

    if (stepType === JOURNEY_STEP_TYPES.HTTP_REQUEST) {
      httpMethod = String(st.httpMethod || st.method || 'GET').trim().toUpperCase();
      requestPath = String(st.requestPath || st.path || '').trim();
      if (!ALLOWED_HTTP_METHODS.has(httpMethod)) {
        errors.push(`${prefix}: httpMethod '${httpMethod}' is not allowed`);
      }
      // Enforce relative path so a journey step can NEVER override target host/protocol
      if (!requestPath.startsWith('/') || requestPath.startsWith('//') || /^https?:\/\//i.test(requestPath)) {
        errors.push(`${prefix}: requestPath must be a relative path starting with a single '/'`);
      } else {
        for (const p of validateTemplateString(requestPath, `${prefix}.requestPath`, errors)) {
          referencedParameters.add(p);
        }
      }

      // Query parameters
      const rawQp = st.queryParams && typeof st.queryParams === 'object' && !Array.isArray(st.queryParams)
        ? st.queryParams
        : {};
      for (const [k, v] of Object.entries(rawQp)) {
        const key = String(k).trim();
        if (!key || key.length > 64) {
          errors.push(`${prefix}: queryParams key '${key}' must be 1–64 characters`);
          continue;
        }
        const valStr = String(v ?? '');
        for (const p of validateTemplateString(valStr, `${prefix}.queryParams.${key}`, errors)) {
          referencedParameters.add(p);
        }
        queryParams[key] = valStr;
      }

      // Non-sensitive headers only
      const rawHeaders = st.headers && typeof st.headers === 'object' && !Array.isArray(st.headers)
        ? st.headers
        : {};
      for (const [k, v] of Object.entries(rawHeaders)) {
        const valStr = v !== undefined && v !== null ? String(v).trim() : '';
        if (SENSITIVE_HEADER_REGEX.test(k) && !DYNAMIC_CORRELATION_HEADER_VALUE_REGEX.test(valStr)) {
          errors.push(
            `${prefix}: sensitive header '${k}' must be configured on environment credentials or reference a correlated '{{variable}}', never an inline secret`
          );
        } else if (!SAFE_HEADER_NAME_REGEX.test(k)) {
          errors.push(`${prefix}: header name '${k}' contains invalid characters`);
        } else if (v !== undefined && v !== null) {
          for (const p of validateTemplateString(valStr, `${prefix}.headers.${k}`, errors)) {
            referencedParameters.add(p);
          }
          headers[String(k).trim()] = valStr;
        }
      }

      // Request body / payloadTemplate
      const rawBody = st.payloadTemplate ?? st.body ?? null;
      if (rawBody !== null && rawBody !== undefined && rawBody !== '') {
        const bodyStr = typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody);
        if (bodyStr.length > 65536) {
          errors.push(`${prefix}: request body cannot exceed 64 KB`);
        } else {
          for (const p of validateTemplateString(bodyStr, `${prefix}.body`, errors)) {
            referencedParameters.add(p);
          }
          payloadTemplate = typeof rawBody === 'string' ? rawBody : rawBody;
        }
      }

      // Expected status codes
      if (st.expectedStatusCodes !== undefined && st.expectedStatusCodes !== null) {
        const rawCodes = Array.isArray(st.expectedStatusCodes)
          ? st.expectedStatusCodes.map(Number)
          : [Number(st.expectedStatusCodes)];
        if (rawCodes.length === 0 || rawCodes.some((c) => !Number.isInteger(c) || c < 100 || c > 599)) {
          errors.push(`${prefix}: expectedStatusCodes must contain valid HTTP status codes (100–599)`);
        } else {
          expectedStatusCodes = Array.from(new Set(rawCodes));
        }
      }

      // Timeout
      timeoutMs = Number(st.timeoutMs ?? 15000);
      if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120000) {
        errors.push(`${prefix}: timeoutMs must be an integer between 100 and 120000`);
      }

      assertions = validateAssertions(st.assertions || [], prefix, errors);
      extractors = validateExtractors(st.extractors || [], prefix, errors);
      for (const ex of extractors) {
        if (ex.variableName) extractedVariables.add(ex.variableName);
      }
    } else if (stepType === JOURNEY_STEP_TYPES.THINK_TIME) {
      thinkTimeMs = Number(st.thinkTimeMs ?? st.durationMs);
      if (!Number.isInteger(thinkTimeMs) || thinkTimeMs < 0 || thinkTimeMs > 30000) {
        errors.push(`${prefix}: thinkTimeMs must be an integer between 0 and 30000`);
      }
    } else if (stepType === JOURNEY_STEP_TYPES.ASSERTION) {
      assertions = validateAssertions(st.assertions || [], prefix, errors);
      if (assertions.length === 0) {
        errors.push(`${prefix}: assertion step must define at least one assertion`);
      }
    }

    return {
      stepKey,
      name: stepName.slice(0, 120),
      executionOrder,
      stepType,
      httpMethod,
      requestPath,
      queryParams,
      headers,
      payloadTemplate,
      expectedStatusCodes,
      timeoutMs,
      thinkTimeMs,
      assertions,
      extractors,
    };
  });

  const sortedSteps = [...steps].sort((a, b) => a.executionOrder - b.executionOrder);

  const journey = {
    journeyKey: rawKey ? String(rawKey).trim() : generateJourneyKey(name),
    applicationId: raw.applicationId ? String(raw.applicationId).trim() : null,
    environmentId: raw.environmentId ? String(raw.environmentId).trim() : null,
    name,
    description: String(raw.description || '').trim().slice(0, 400),
    weight,
    steps: sortedSteps,
    metadata: raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata) ? raw.metadata : {},
  };

  journey.definitionHash = computeJourneyHash(journey);

  return {
    valid: errors.length === 0,
    errors,
    journey,
    referencedParameters: Array.from(referencedParameters),
    extractedVariables: Array.from(extractedVariables),
  };
}

function validateAndNormalizeJourney(raw = {}) {
  const result = inspectJourneyDefinition(raw);
  if (!result.valid) {
    throw new ValidationError('Invalid journey definition', result.errors);
  }
  return result.journey;
}

module.exports = {
  generateJourneyKey,
  inspectJourneyDefinition,
  validateAndNormalizeJourney,
  computeJourneyHash,
  SENSITIVE_HEADER_REGEX,
  SAFE_PARAM_NAME_REGEX,
  JMETER_FUNC_INJECTION_REGEX,
};
