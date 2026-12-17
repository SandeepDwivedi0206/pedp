/**
 * PEDP DogStatsD Custom Application Metrics Client
 *
 * Emits structured application, database, and runtime metrics to the Datadog
 * Agent over UDP (DogStatsD) with consistent PEDP tags:
 *   - environment:performance-demo
 *   - application:sample-billing
 *   - service:pedp-billing-api
 *   - test_type:<smoke|load|stress|spike|endurance|manual>
 *   - scenario:<billing-workflow|...>
 *
 * Graceful Fallback:
 *   When DD_API_KEY is unset or DD_DOGSTATSD_ENABLED=false, metrics are still
 *   counted locally for observability diagnostics without opening UDP sockets
 *   or throwing errors.
 */

const StatsD = require('hot-shots');
const config = require('../config/env');

function sanitizeTagValue(value, fallback = 'unknown') {
  if (value === undefined || value === null || value === '') return fallback;
  return String(value)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_./:-]+/g, '_')
    .slice(0, 80);
}

class PedpDogStatsD {
  constructor(options = {}) {
    const ddCfg = { ...config.datadog, ...options };
    this.enabled = Boolean(ddCfg.dogstatsdEnabled);
    this.host = ddCfg.agentHost;
    this.port = ddCfg.dogstatsdPort;
    this.globalTags = [
      `environment:${sanitizeTagValue(ddCfg.env, 'performance-demo')}`,
      `application:${sanitizeTagValue(ddCfg.app, 'sample-billing')}`,
      `service:${sanitizeTagValue(ddCfg.service, 'pedp-billing-api')}`,
      `version:${sanitizeTagValue(ddCfg.version, '1.0.0')}`,
    ];

    this.emittedCount = 0;
    this.transportErrors = 0;
    this.lastError = null;
    this.client = null;
    this.runtimeInterval = null;

    if (this.enabled) {
      this.client = options.client || new StatsD({
        host: this.host,
        port: this.port,
        prefix: 'pedp.',
        globalTags: this.globalTags,
        errorHandler: (err) => {
          this.transportErrors += 1;
          this.lastError = err.message;
        },
      });
    }
  }

  buildTags(extraTags = {}) {
    const tags = [];
    for (const [key, value] of Object.entries(extraTags)) {
      if (value !== undefined && value !== null && value !== '') {
        tags.push(`${sanitizeTagValue(key)}:${sanitizeTagValue(value)}`);
      }
    }
    return tags;
  }

  increment(metric, value = 1, extraTags = {}) {
    this.emittedCount += 1;
    if (!this.client) return;
    try {
      this.client.increment(metric, value, this.buildTags(extraTags));
    } catch (err) {
      this.transportErrors += 1;
      this.lastError = err.message;
    }
  }

  gauge(metric, value, extraTags = {}) {
    this.emittedCount += 1;
    if (!this.client) return;
    try {
      this.client.gauge(metric, Number(value), this.buildTags(extraTags));
    } catch (err) {
      this.transportErrors += 1;
      this.lastError = err.message;
    }
  }

  histogram(metric, value, extraTags = {}) {
    this.emittedCount += 1;
    if (!this.client) return;
    try {
      this.client.histogram(metric, Number(value), this.buildTags(extraTags));
    } catch (err) {
      this.transportErrors += 1;
      this.lastError = err.message;
    }
  }

  recordHttpRequest({ endpoint, method, statusCode, durationMs, activeConnections, testType, scenario }) {
    const tags = {
      endpoint,
      method,
      status_code: String(statusCode),
      test_type: testType || 'manual',
      scenario: scenario || 'interactive',
    };
    this.increment('http.requests.count', 1, tags);
    this.histogram('http.request.duration_ms', durationMs, tags);
    this.gauge('http.active_connections', activeConnections, {
      test_type: tags.test_type,
      scenario: tags.scenario,
    });
    if (statusCode >= 400) {
      this.increment('http.errors.count', 1, tags);
    }
  }

  recordDbQuery({ durationMs, isError = false, operation = 'query' }) {
    const tags = { operation };
    this.histogram('db.query.duration_ms', durationMs, tags);
    if (isError) {
      this.increment('db.query.errors.count', 1, tags);
    }
  }

  recordDbPool({ totalCount = 0, idleCount = 0, waitingCount = 0 }) {
    this.gauge('db.pool.total', totalCount);
    this.gauge('db.pool.idle', idleCount);
    this.gauge('db.pool.waiting', waitingCount);
  }

  recordRuntimeStats({ rssMb, heapUsedMb, cpuPercent }) {
    this.gauge('process.memory.rss_mb', rssMb);
    this.gauge('process.memory.heap_used_mb', heapUsedMb);
    this.gauge('process.cpu.percent', cpuPercent);
  }

  startRuntimeReporter(getSnapshotFn, getDbMetricsFn, intervalMs = 10000) {
    if (this.runtimeInterval) return;
    this.runtimeInterval = setInterval(() => {
      try {
        const snap = getSnapshotFn();
        const dbMetrics = getDbMetricsFn();
        this.recordRuntimeStats({
          rssMb: snap.process.memory.rssMb,
          heapUsedMb: snap.process.memory.heapUsedMb,
          cpuPercent: snap.process.cpu.percent,
        });
        this.recordDbPool(dbMetrics.pool);
      } catch (_) {
        // Keep runtime reporter resilient
      }
    }, intervalMs);
    if (typeof this.runtimeInterval.unref === 'function') {
      this.runtimeInterval.unref();
    }
  }

  close() {
    if (this.runtimeInterval) {
      clearInterval(this.runtimeInterval);
      this.runtimeInterval = null;
    }
    if (this.client && typeof this.client.close === 'function') {
      return new Promise((resolve) => {
        this.client.close(() => resolve());
      });
    }
    return Promise.resolve();
  }

  getStatus() {
    return {
      enabled: this.enabled,
      mode: this.enabled ? 'dogstatsd-udp' : 'local-fallback',
      agentHost: this.host,
      port: this.port,
      globalTags: [...this.globalTags],
      emittedCount: this.emittedCount,
      transportErrors: this.transportErrors,
      lastError: this.lastError,
    };
  }
}

const dogstatsd = new PedpDogStatsD();

module.exports = {
  PedpDogStatsD,
  dogstatsd,
  sanitizeTagValue,
};
