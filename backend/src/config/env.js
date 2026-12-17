const path = require('path');
const dotenv = require('dotenv');

// Load root .env if present, then backend/.env without overriding existing env vars
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

function toInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function toBool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  return String(value).toLowerCase() === 'true';
}

const apiKeyConfigured = Boolean(process.env.DD_API_KEY && process.env.DD_API_KEY.trim() !== '');
const traceEnabled = apiKeyConfigured && toBool(process.env.DD_TRACE_ENABLED, true);
const dogstatsdEnabled = apiKeyConfigured && toBool(process.env.DD_DOGSTATSD_ENABLED, true);

function resolveDatadogMode() {
  if (traceEnabled && dogstatsdEnabled) return 'datadog-apm-and-dogstatsd';
  if (traceEnabled) return 'datadog-apm';
  if (dogstatsdEnabled) return 'datadog-dogstatsd';
  return 'local-fallback';
}

const config = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: toInt(process.env.PORT, 3001),
  appVersion: process.env.APP_VERSION || '1.0.0',
  logLevel: process.env.LOG_LEVEL || 'info',

  db: {
    host: process.env.POSTGRES_HOST || 'localhost',
    port: toInt(process.env.POSTGRES_PORT, 5432),
    database: process.env.POSTGRES_DB || 'pedp_billing',
    user: process.env.POSTGRES_USER || 'pedp_user',
    password: process.env.POSTGRES_PASSWORD || 'pedp_local_dev_password',
    max: toInt(process.env.DB_POOL_MAX, 20),
    idleTimeoutMillis: toInt(process.env.DB_POOL_IDLE_TIMEOUT_MS, 30000),
    connectionTimeoutMillis: toInt(process.env.DB_POOL_CONNECTION_TIMEOUT_MS, 5000),
  },

  seed: {
    claimsCount: toInt(process.env.SEED_CLAIMS_COUNT, 10000),
    paymentsCount: toInt(process.env.SEED_PAYMENTS_COUNT, 5000),
    batchSize: toInt(process.env.SEED_BATCH_SIZE, 500),
    force: toBool(process.env.SEED_FORCE, false),
  },

  security: {
    corsOrigin: process.env.CORS_ORIGIN || '*',
    rateLimitEnabled: toBool(process.env.RATE_LIMIT_ENABLED, false),
    rateLimitWindowMs: toInt(process.env.RATE_LIMIT_WINDOW_MS, 60000),
    rateLimitMaxRequests: toInt(process.env.RATE_LIMIT_MAX_REQUESTS, 1000),
    adminApiToken: process.env.ADMIN_API_TOKEN || 'pedp_local_admin_token',
    managementRateLimitMax: toInt(process.env.MANAGEMENT_RATE_LIMIT_MAX, 30),
  },

  jmeter: {
    resultsDir:
      process.env.JMETER_RESULTS_DIR ||
      path.resolve(__dirname, '../../../jmeter/results'),
    reportsDir:
      process.env.PEDP_REPORTS_DIR ||
      path.resolve(__dirname, '../../../reports'),
    analysisDir:
      process.env.PEDP_ANALYSIS_DIR ||
      path.resolve(__dirname, '../../../analysis'),
    internalTargetUrl:
      process.env.INTERNAL_TARGET_URL ||
      `http://127.0.0.1:${toInt(process.env.PORT, 3001)}`,
  },

  bottleneck: {
    // Strictly disabled in production unless explicitly opted-in for isolated demo container
    simulationAllowed:
      (process.env.NODE_ENV || 'development') !== 'production' ||
      toBool(process.env.ENABLE_BOTTLENECK_SIMULATION, false),
  },

  cache: {
    enabled: toBool(process.env.CACHE_ENABLED, false),
    ttlSeconds: toInt(process.env.CACHE_TTL_SECONDS, 30),
    redisHost: process.env.REDIS_HOST || '',
    redisPort: toInt(process.env.REDIS_PORT, 6379),
  },

  datadog: {
    enabled: traceEnabled || dogstatsdEnabled,
    traceEnabled,
    dogstatsdEnabled,
    apiKeyConfigured,
    mode: resolveDatadogMode(),
    site: process.env.DD_SITE || 'datadoghq.com',
    env: process.env.DD_ENV || 'performance-demo',
    app: process.env.DD_APP || 'sample-billing',
    service: process.env.DD_SERVICE || 'pedp-billing-api',
    version: process.env.DD_VERSION || process.env.APP_VERSION || '1.0.0',
    agentHost: process.env.DD_AGENT_HOST || 'datadog-agent',
    traceAgentPort: toInt(process.env.DD_TRACE_AGENT_PORT, 8126),
    dogstatsdPort: toInt(process.env.DD_DOGSTATSD_PORT, 8125),
    runtimeMetricsEnabled: toBool(process.env.DD_RUNTIME_METRICS_ENABLED, true),
    logInjection: toBool(process.env.DD_LOGS_INJECTION, true),
  },

  thresholds: {
    p95ResponseTimeMs: toInt(process.env.THRESHOLD_P95_MS, 1000),
    errorRatePercent: Number(process.env.THRESHOLD_ERROR_RATE_PCT || 1),
    cpuWarningPercent: toInt(process.env.THRESHOLD_CPU_WARNING_PCT, 80),
    memoryWarningPercent: toInt(process.env.THRESHOLD_MEMORY_WARNING_PCT, 85),
    dbQueryP95Ms: toInt(process.env.THRESHOLD_DB_QUERY_P95_MS, 200),
  },
};

module.exports = config;
