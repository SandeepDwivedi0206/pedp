/**
 * PEDP P6 — Typed Intelligence Errors & Secret Redaction
 *
 * Ensures AI API keys, bearer tokens, cookies, and sensitive headers
 * are never leaked in error messages, logs, or audit metadata.
 */

const SECRET_PATTERNS = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi,
  /(sk-[A-Za-z0-9_-]{8,})/g,
  /(api[_-]?key["'\s:=]+)[^\s"',;}{]+/gi,
  /(authorization["'\s:=]+)[^\s"',;}{]+/gi,
  /(x-pedp-admin-token["'\s:=]+)[^\s"',;}{]+/gi,
  /(dd-api-key["'\s:=]+)[^\s"',;}{]+/gi,
  /(dd-application-key["'\s:=]+)[^\s"',;}{]+/gi,
  /(cookie["'\s:=]+)[^\s"',;}{]+/gi,
  /(password["'\s:=]+)[^\s"',;}{]+/gi,
];

function redactSecrets(input) {
  if (input === null || input === undefined) return '';
  let text = typeof input === 'string' ? input : JSON.stringify(input);
  for (const re of SECRET_PATTERNS) {
    text = text.replace(re, (match, prefix) => (prefix ? `${prefix}[REDACTED]` : '[REDACTED]'));
  }
  return text;
}

class IntelligenceError extends Error {
  constructor(message, { statusCode = 500, code = 'INTELLIGENCE_ERROR', details = null } = {}) {
    super(redactSecrets(message));
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

class IntelligenceValidationError extends IntelligenceError {
  constructor(message, details = null) {
    super(message, { statusCode: 400, code: 'INTELLIGENCE_VALIDATION_ERROR', details });
  }
}

class BaselineCompatibilityError extends IntelligenceError {
  constructor(message, details = null) {
    super(message, { statusCode: 409, code: 'BASELINE_INCOMPATIBLE', details });
  }
}

class AnalysisConflictError extends IntelligenceError {
  constructor(message, details = null) {
    super(message, { statusCode: 409, code: 'ANALYSIS_IN_PROGRESS', details });
  }
}

class AiProviderError extends IntelligenceError {
  constructor(message, { statusCode = 502, code = 'AI_PROVIDER_ERROR', retryable = false, details = null } = {}) {
    super(message, { statusCode, code, details });
    this.retryable = retryable;
  }
}

class AiResponseValidationError extends IntelligenceError {
  constructor(message, details = null) {
    super(message, { statusCode: 422, code: 'AI_RESPONSE_VALIDATION_ERROR', details });
  }
}

module.exports = {
  redactSecrets,
  IntelligenceError,
  IntelligenceValidationError,
  BaselineCompatibilityError,
  AnalysisConflictError,
  AiProviderError,
  AiResponseValidationError,
};
