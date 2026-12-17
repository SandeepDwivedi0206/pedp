/**
 * PEDP P5 — Typed Observability Errors with Mandatory Secret Redaction
 *
 * Ensures provider API keys, application keys, Bearer tokens, or sensitive headers
 * are NEVER leaked in error messages, stack traces, logs, or API responses.
 */

const { AppError } = require('../utils/errors');
const { redactSensitiveText } = require('../security/targetPolicy');

const EXTRA_SECRET_PATTERNS = [
  /(DD-API-KEY\s*[:=]\s*)[^\s,;'"&]+/gi,
  /(DD-APPLICATION-KEY\s*[:=]\s*)[^\s,;'"&]+/gi,
  /(api[_-]?key\s*[:=]\s*)[^\s,;'"&]+/gi,
  /(app(?:lication)?[_-]?key\s*[:=]\s*)[^\s,;'"&]+/gi,
];

function sanitizeObservabilityMessage(message) {
  let out = redactSensitiveText(String(message || 'Observability error'));
  for (const regex of EXTRA_SECRET_PATTERNS) {
    out = out.replace(regex, '$1[REDACTED]');
  }
  return out;
}

class ObservabilityError extends AppError {
  constructor(message, { statusCode = 500, code = 'OBSERVABILITY_ERROR', details = null, provider = null } = {}) {
    super(sanitizeObservabilityMessage(message), statusCode, code, details);
    this.name = 'ObservabilityError';
    this.provider = provider;
  }
}

class ObservabilityValidationError extends ObservabilityError {
  constructor(message, details = null) {
    super(message, { statusCode: 400, code: 'OBSERVABILITY_VALIDATION_ERROR', details });
    this.name = 'ObservabilityValidationError';
  }
}

class ProviderAuthError extends ObservabilityError {
  constructor(message, { provider = null, details = null } = {}) {
    super(message || 'Observability provider authentication failed', {
      statusCode: 502,
      code: 'PROVIDER_AUTH_ERROR',
      details,
      provider,
    });
    this.name = 'ProviderAuthError';
    this.retryable = false;
  }
}

class ProviderRateLimitError extends ObservabilityError {
  constructor(message, { provider = null, retryAfterMs = null, details = null } = {}) {
    super(message || 'Observability provider rate limit exceeded', {
      statusCode: 429,
      code: 'PROVIDER_RATE_LIMIT',
      details,
      provider,
    });
    this.name = 'ProviderRateLimitError';
    this.retryable = true;
    this.retryAfterMs = retryAfterMs;
  }
}

class ProviderTimeoutError extends ObservabilityError {
  constructor(message, { provider = null, timeoutMs = null } = {}) {
    super(message || `Observability provider request timed out after ${timeoutMs || 'configured'}ms`, {
      statusCode: 504,
      code: 'PROVIDER_TIMEOUT',
      provider,
    });
    this.name = 'ProviderTimeoutError';
    this.retryable = true;
    this.timeoutMs = timeoutMs;
  }
}

class ProviderCircuitOpenError extends ObservabilityError {
  constructor(message, { provider = null, resetAt = null } = {}) {
    super(message || `Circuit breaker is OPEN for observability provider '${provider || 'unknown'}'`, {
      statusCode: 503,
      code: 'PROVIDER_CIRCUIT_OPEN',
      provider,
    });
    this.name = 'ProviderCircuitOpenError';
    this.retryable = false;
    this.resetAt = resetAt;
  }
}

module.exports = {
  sanitizeObservabilityMessage,
  ObservabilityError,
  ObservabilityValidationError,
  ProviderAuthError,
  ProviderRateLimitError,
  ProviderTimeoutError,
  ProviderCircuitOpenError,
};
