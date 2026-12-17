const config = require('../config/env');
const { AppError } = require('../utils/errors');
const { redactSensitiveText } = require('../security/targetPolicy');

function notFoundHandler(req, res) {
  res.status(404).json({
    error: {
      code: 'ROUTE_NOT_FOUND',
      message: `Route ${req.method} ${req.originalUrl} not found`,
    },
  });
}

function errorHandler(err, req, res, _next) {
  // Handle malformed JSON payloads cleanly
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({
      error: {
        code: 'INVALID_JSON',
        message: 'Request body contains invalid JSON',
      },
    });
  }

  // Map PostgreSQL constraint error codes to HTTP status codes
  if (err && err.code === '23505') {
    return res.status(409).json({
      error: {
        code: 'DUPLICATE_RESOURCE',
        message: 'A record with the provided unique identifier already exists',
      },
    });
  }

  if (err && err.code === '23503') {
    return res.status(400).json({
      error: {
        code: 'FOREIGN_KEY_VIOLATION',
        message: 'Referenced record does not exist',
      },
    });
  }

  if (err && err.code === '22P02') {
    return res.status(400).json({
      error: {
        code: 'INVALID_INPUT_SYNTAX',
        message: 'One or more parameters have an invalid format',
      },
    });
  }

  if (err instanceof AppError) {
    const payload = {
      error: {
        code: err.code,
        message: redactSensitiveText(err.message),
      },
    };
    if (err.details) {
      payload.error.details = Array.isArray(err.details)
        ? err.details.map((d) => redactSensitiveText(d))
        : err.details;
    }
    return res.status(err.statusCode).json(payload);
  }

  // Unexpected internal error
  if (config.nodeEnv !== 'test') {
    console.error('[error]', redactSensitiveText(err && err.message ? err.message : err));
  }

  return res.status(500).json({
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message:
        config.nodeEnv === 'production'
          ? 'An unexpected error occurred'
          : redactSensitiveText(err?.message || 'An unexpected error occurred'),
    },
  });
}

module.exports = {
  notFoundHandler,
  errorHandler,
};
