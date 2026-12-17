const config = require('../config/env');
const db = require('../db/pool');
const { metricsCollector } = require('../middleware/metrics');
const { getTracerStatus } = require('../monitoring/tracer');
const { dogstatsd } = require('../monitoring/dogstatsd');
const bottleneckService = require('../services/bottleneckService');
const { reportCache } = require('../services/cacheService');
const { nodeRuntimeAgent } = require('../observability/agent/nodeRuntimeAgent');

function getMetrics(req, res) {
  const snapshot = metricsCollector.getSnapshot();
  const dbMetrics = db.getDbMetrics();

  res.status(200).json({
    service: 'pedp-billing-api',
    version: config.appVersion,
    environment: config.nodeEnv,
    timestamp: new Date().toISOString(),
    ...snapshot,
    runtime: nodeRuntimeAgent.getSnapshot(),
    database: dbMetrics,
    bottlenecks: bottleneckService.getState(),
    optimizations: {
      cache: reportCache.getStatus(),
    },
    thresholds: config.thresholds,
    dataSource: 'live-runtime-telemetry',
    monitoring: {
      datadog: {
        enabled: config.datadog.enabled,
        mode: config.datadog.mode,
        apiKeyConfigured: config.datadog.apiKeyConfigured,
        site: config.datadog.site,
        env: config.datadog.env,
        app: config.datadog.app,
        service: config.datadog.service,
        version: config.datadog.version,
        tags: {
          environment: config.datadog.env,
          application: config.datadog.app,
          service: config.datadog.service,
        },
        apm: getTracerStatus(),
        dogstatsd: dogstatsd.getStatus(),
      },
    },
  });
}

module.exports = {
  getMetrics,
};
