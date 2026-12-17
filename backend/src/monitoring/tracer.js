/**
 * PEDP Datadog APM Tracer Initializer
 *
 * IMPORTANT: Must be imported as the very first module in src/server.js so
 * dd-trace can instrument Express and pg before they are loaded.
 *
 * Graceful Fallback:
 *   When DD_API_KEY is unset or DD_TRACE_ENABLED=false, dd-trace is never
 *   initialized and all helper functions behave as zero-overhead no-ops.
 *   Never logs or exposes DD_API_KEY.
 */

const config = require('../config/env');

let tracerInstance = null;
let initialized = false;
let initError = null;

function initTracer(customConfig = config.datadog) {
  if (initialized) {
    return tracerInstance;
  }

  if (!customConfig.traceEnabled) {
    return null;
  }

  try {
    // Lazy-require so test/local-fallback runs pay zero startup overhead
    // eslint-disable-next-line global-require
    const ddTrace = require('dd-trace');
    tracerInstance = ddTrace.init({
      service: customConfig.service,
      env: customConfig.env,
      version: customConfig.version,
      hostname: customConfig.agentHost,
      port: customConfig.traceAgentPort,
      runtimeMetrics: customConfig.runtimeMetricsEnabled,
      logInjection: customConfig.logInjection,
      tags: {
        environment: customConfig.env,
        application: customConfig.app,
        platform: 'pedp',
      },
    });
    initialized = true;
    console.log(
      `[pedp-monitoring] Datadog APM initialized (service=${customConfig.service}, env=${customConfig.env}, agent=${customConfig.agentHost}:${customConfig.traceAgentPort})`
    );
  } catch (err) {
    initError = err.message;
    tracerInstance = null;
    console.warn(
      `[pedp-monitoring] Datadog APM unavailable (${err.message}). Continuing in local-fallback mode.`
    );
  }

  return tracerInstance;
}

/**
 * Attach JMeter / performance scenario correlation tags to the active APM span.
 */
function tagActiveSpan(tags = {}) {
  if (!tracerInstance) return;
  try {
    const scope = tracerInstance.scope();
    const span = scope ? scope.active() : null;
    if (span && typeof span.addTags === 'function') {
      span.addTags(tags);
    }
  } catch (_) {
    // Never fail an application request due to tracing errors
  }
}

function getTracerStatus() {
  return {
    enabled: initialized && Boolean(tracerInstance),
    configured: config.datadog.traceEnabled,
    agentHost: config.datadog.agentHost,
    traceAgentPort: config.datadog.traceAgentPort,
    error: initError,
  };
}

// Auto-initialize on first require when configured (skipped cleanly in local fallback)
initTracer();

module.exports = {
  initTracer,
  tagActiveSpan,
  getTracerStatus,
};
