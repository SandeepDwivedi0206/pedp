const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const morgan = require('morgan');
const config = require('./config/env');
const routes = require('./routes');
const { metricsCollector } = require('./middleware/metrics');
const { createRateLimiter } = require('./middleware/rateLimiter');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');

function createApp() {
  const app = express();

  app.disable('x-powered-by');
  if (config.security.trustProxy) {
    app.set('trust proxy', config.security.trustProxy);
  }
  app.use(helmet());
  app.use(cors({ origin: config.security.corsOrigin }));
  app.use('/api/datasets', express.json({ limit: '8mb' }));
  app.use(express.json({ limit: '1mb' }));
  app.use(metricsCollector.middleware());

  if (config.nodeEnv !== 'test') {
    app.use(morgan(config.nodeEnv === 'production' ? 'combined' : 'dev'));
  }

  app.use(createRateLimiter());
  app.use('/', routes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

const app = createApp();

module.exports = app;
module.exports.createApp = createApp;
