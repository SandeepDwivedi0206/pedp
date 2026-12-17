const rateLimit = require('express-rate-limit');
const config = require('../config/env');

function createRateLimiter() {
  if (!config.security.rateLimitEnabled) {
    return (req, res, next) => next();
  }

  return rateLimit({
    windowMs: config.security.rateLimitWindowMs,
    max: config.security.rateLimitMaxRequests,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: {
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many requests, please try again later.',
      },
    },
  });
}

module.exports = {
  createRateLimiter,
};
