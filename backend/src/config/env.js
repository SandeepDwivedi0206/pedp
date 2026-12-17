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
    trustProxy: process.env.TRUST_PROXY !== undefined ? toInt(process.env.TRUST_PROXY, 1) : 1,
    rateLimitEnabled: toBool(process.env.RATE_LIMIT_ENABLED, false),
    rateLimitWindowMs: toInt(process.env.RATE_LIMIT_WINDOW_MS, 60000),
    rateLimitMaxRequests: toInt(process.env.RATE_LIMIT_MAX_REQUESTS, 1000),
    adminApiToken: process.env.ADMIN_API_TOKEN || 'pedp_local_admin_token',
    managementRateLimitMax: toInt(process.env.MANAGEMENT_RATE_LIMIT_MAX, 30),
    secretEncryptionKey: process.env.PEDP_SECRET_ENCRYPTION_KEY || '',
  },

  targetPolicy: {
    allowedHosts: (process.env.PEDP_ALLOWED_TARGET_HOSTS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    allowedPrivateCidrs: (process.env.PEDP_ALLOWED_PRIVATE_CIDRS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    allowPrivateTargets: toBool(process.env.PEDP_ALLOW_PRIVATE_TARGETS, false),
    allowedPorts: (process.env.PEDP_ALLOWED_TARGET_PORTS || '')
      .split(',')
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter(Number.isInteger),
  },

  jmeter: {
    resultsDir:
      process.env.JMETER_RESULTS_DIR ||
      path.resolve(__dirname, '../../../jmeter/results'),
    testPlansDir:
      process.env.JMETER_TEST_PLANS_DIR ||
      path.resolve(__dirname, '../../../jmeter/test-plans'),
    dataDir:
      process.env.JMETER_DATA_DIR ||
      path.resolve(__dirname, '../../../jmeter/data'),
    scriptsDir:
      process.env.JMETER_SCRIPTS_DIR ||
      path.resolve(__dirname, '../../../jmeter/scripts'),
    reportsDir:
      process.env.PEDP_REPORTS_DIR ||
      path.resolve(__dirname, '../../../reports'),
    analysisDir:
      process.env.PEDP_ANALYSIS_DIR ||
      path.resolve(__dirname, '../../../analysis'),
    bin: process.env.JMETER_BIN || (process.platform === 'win32' ? 'jmeter.bat' : 'jmeter'),
    executionMode: process.env.JMETER_EXECUTION_MODE || 'jmeter',
    forceKillAfterMs: toInt(process.env.JMETER_FORCE_KILL_MS, 5000),
    internalTargetUrl:
      process.env.INTERNAL_TARGET_URL ||
      `http://127.0.0.1:${toInt(process.env.PORT, 3001)}`,
  },

  execution: {
    maxConcurrentRuns: Math.max(1, toInt(process.env.PEDP_MAX_CONCURRENT_RUNS, 1)),
    queuePollIntervalMs: Math.max(250, toInt(process.env.PEDP_QUEUE_POLL_MS, 1500)),
    leaseDurationMs: Math.max(15000, toInt(process.env.PEDP_QUEUE_LEASE_MS, 60000)),
    leaseHeartbeatMs: Math.max(5000, toInt(process.env.PEDP_QUEUE_HEARTBEAT_MS, 15000)),
    autoMigrateOnStartup: toBool(process.env.PEDP_AUTO_MIGRATE_ON_STARTUP, true),
  },

  retention: {
    completedMetadataDays: Math.max(1, toInt(process.env.PEDP_RETENTION_COMPLETED_DAYS, 90)),
    failedCancelledMetadataDays: Math.max(1, toInt(process.env.PEDP_RETENTION_FAILED_DAYS, 30)),
    artifactDays: Math.max(1, toInt(process.env.PEDP_RETENTION_ARTIFACTS_DAYS, 30)),
    auditDays: Math.max(1, toInt(process.env.PEDP_RETENTION_AUDIT_DAYS, 365)),
  },

  workloadPolicy: {
    maxVus: Math.max(1, toInt(process.env.PEDP_MAX_VUS, 200)),
    maxRps: Math.max(1, Number(process.env.PEDP_MAX_RPS || 500)),
    maxTestDurationSeconds: Math.max(5, toInt(process.env.PEDP_MAX_TEST_DURATION_SECONDS, 3600)),
    maxConcurrentRuns: Math.max(1, toInt(process.env.PEDP_MAX_CONCURRENT_RUNS, 1)),
    maxStages: Math.max(1, toInt(process.env.PEDP_MAX_STAGES, 12)),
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

  datasets: {
    storageDir:
      process.env.PEDP_DATASET_STORAGE_DIR ||
      path.resolve(__dirname, '../../../reports/datasets'),
    maxBytes: toInt(process.env.PEDP_MAX_DATASET_BYTES, 5 * 1024 * 1024),
    maxRows: toInt(process.env.PEDP_MAX_DATASET_ROWS, 50000),
    maxColumns: toInt(process.env.PEDP_MAX_DATASET_COLUMNS, 50),
  },

  observability: {
    collectionIntervalMs: Math.max(5000, toInt(process.env.PEDP_OBS_COLLECTION_INTERVAL_MS, 15000)),
    queryTimeoutMs: Math.max(1000, toInt(process.env.PEDP_OBS_QUERY_TIMEOUT_MS, 10000)),
    maxProviderConcurrency: Math.max(1, Math.min(16, toInt(process.env.PEDP_OBS_MAX_CONCURRENCY, 4))),
    retryCount: Math.max(0, Math.min(5, toInt(process.env.PEDP_OBS_RETRY_COUNT, 2))),
    retryBaseDelayMs: Math.max(100, toInt(process.env.PEDP_OBS_RETRY_BASE_MS, 400)),
    circuitBreakerThreshold: Math.max(2, toInt(process.env.PEDP_OBS_CIRCUIT_THRESHOLD, 5)),
    circuitBreakerResetMs: Math.max(5000, toInt(process.env.PEDP_OBS_CIRCUIT_RESET_MS, 60000)),
    metricsRetentionDays: Math.max(1, toInt(process.env.PEDP_OBS_METRICS_RETENTION_DAYS, 90)),
    tracesRetentionDays: Math.max(1, toInt(process.env.PEDP_OBS_TRACES_RETENTION_DAYS, 14)),
    maxQueryWindowSec: Math.max(60, toInt(process.env.PEDP_OBS_MAX_QUERY_WINDOW_SEC, 86400)),
    maxRecordsPerRequest: Math.max(10, Math.min(5000, toInt(process.env.PEDP_OBS_MAX_RECORDS_PER_REQUEST, 1000))),
    persistTraces: toBool(process.env.PEDP_OBS_PERSIST_TRACES, false),
    defaultPaddingSec: Math.max(0, toInt(process.env.PEDP_OBS_DEFAULT_WINDOW_PADDING_SEC, 60)),
  },

  intelligence: {
    autoAnalyzeOnComplete: toBool(process.env.PEDP_INTEL_AUTO_ANALYZE, true),
    aiEnabled: toBool(process.env.PEDP_INTEL_AI_ENABLED, Boolean(process.env.PEDP_AI_BASE_URL || process.env.PEDP_LLM_BASE_URL)),
    aiProvider: process.env.PEDP_AI_PROVIDER || 'openai_compatible',
    aiBaseUrl: (process.env.PEDP_AI_BASE_URL || process.env.PEDP_LLM_BASE_URL || '').trim().replace(/\/+$/, ''),
    aiModel: (process.env.PEDP_AI_MODEL || process.env.PEDP_LLM_MODEL || '').trim(),
    aiApiKey: process.env.PEDP_AI_API_KEY || process.env.PEDP_LLM_API_KEY || '',
    aiTimeoutMs: Math.max(1000, toInt(process.env.PEDP_AI_TIMEOUT_MS || process.env.PEDP_LLM_TIMEOUT_MS, 20000)),
    aiMaxTokens: Math.max(256, Math.min(4096, toInt(process.env.PEDP_AI_MAX_TOKENS, 1400))),
    aiAllowedHosts: (process.env.PEDP_AI_ALLOWED_HOSTS || 'api.openai.com,api.groq.com,api.anthropic.com,localhost,127.0.0.1')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    retentionDays: Math.max(1, toInt(process.env.PEDP_INTEL_RETENTION_DAYS, 90)),
    aiContextRetentionDays: Math.max(1, toInt(process.env.PEDP_INTEL_AI_CONTEXT_RETENTION_DAYS, 30)),
    baselineTolerancePct: Math.max(1, Number(process.env.PEDP_INTEL_BASELINE_TOLERANCE_PCT || 10)),
    errorTolerancePts: Math.max(0.1, Number(process.env.PEDP_INTEL_ERROR_TOLERANCE_PTS || 0.5)),
  },
};

module.exports = config;
