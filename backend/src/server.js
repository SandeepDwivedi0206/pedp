// Datadog APM tracer MUST be imported before Express and pg
require('./monitoring/tracer');

const config = require('./config/env');
const app = require('./app');
const db = require('./db/pool');
const { runMigrations } = require('./db/migrate');
const { setDbPersistenceEnabled, getWorkerId } = require('./persistence/persistenceState');
const { migrateLegacyAppTargetsToPostgres } = require('./persistence/configMigration');
const { reconcileOnStartup } = require('./persistence/crashRecovery');
const { metricsCollector } = require('./middleware/metrics');
const { dogstatsd } = require('./monitoring/dogstatsd');
const { reportCache } = require('./services/cacheService');
const testExecutionService = require('./services/testExecutionService');
const observabilityService = require('./observability/observabilityService');
const intelligenceService = require('./intelligence/intelligenceService');

// Connect optional Redis cache if REDIS_HOST is configured (non-blocking fallback)
reportCache.initRedisIfConfigured();

// Sample initial point immediately, then record runtime history every 5s
metricsCollector.recordHistoryPoint();
const historyTimer = setInterval(() => {
  metricsCollector.recordHistoryPoint();
}, 5000);
if (typeof historyTimer.unref === 'function') {
  historyTimer.unref();
}

dogstatsd.startRuntimeReporter(
  () => metricsCollector.getSnapshot(),
  () => db.getDbMetrics(),
  10000
);

let server = null;

async function initializePlatformPersistence() {
  if (config.execution.autoMigrateOnStartup) {
    const mig = await runMigrations();
    console.log(
      `[pedp-platform] Migrations verified: applied=${mig.applied.length}, skipped=${mig.skipped.length}, schemaValid=${mig.validation?.valid}`
    );
  }
  setDbPersistenceEnabled(true);

  const cfgMig = await migrateLegacyAppTargetsToPostgres();
  if (cfgMig.sourceExists && cfgMig.imported.length > 0) {
    console.log(
      `[pedp-platform] Imported ${cfgMig.imported.length} legacy app target(s) into PostgreSQL (backup: ${cfgMig.backupPath})`
    );
  }

  const recovery = await reconcileOnStartup();
  console.log(
    `[pedp-platform] Crash recovery ready (worker=${getWorkerId()}): reconciledFailed=${recovery.reconciledFailed.length}, orphansTerminated=${recovery.orphansTerminated.length}, queuedToResume=${recovery.eligibleQueuedRuns.length}`
  );

  testExecutionService.startScheduler();
  const obsInit = await observabilityService.initializeObservabilityOnStartup();
  if (obsInit.reconciledCollections.length > 0) {
    console.log(
      `[pedp-platform] Reconciled ${obsInit.reconciledCollections.length} interrupted observability collection(s).`
    );
  }
  const intelInit = await intelligenceService.initializeIntelligenceOnStartup();
  if (intelInit.reconciledAnalyses.length > 0) {
    console.log(
      `[pedp-platform] Reconciled ${intelInit.reconciledAnalyses.length} interrupted intelligence analysis job(s).`
    );
  }
}

async function startServer() {
  try {
    await initializePlatformPersistence();
  } catch (err) {
    console.error('[pedp-billing-api] Fatal PostgreSQL platform initialization failure:', err.message);
    process.exit(1);
  }

  server = app.listen(config.port, () => {
    console.log(
      `[pedp-billing-api] Listening on port ${config.port} (env=${config.nodeEnv}, version=${config.appVersion}, monitoring=${config.datadog.mode}, persistence=postgresql)`
    );
  });
}

async function shutdown(signal) {
  console.log(`[pedp-billing-api] Received ${signal}, shutting down gracefully...`);
  clearInterval(historyTimer);
  await observabilityService.shutdownObservability();
  await testExecutionService.cleanupActiveRunsOnShutdown();
  const finalize = async () => {
    try {
      await reportCache.close();
      await dogstatsd.close();
      await db.closePool();
      console.log('[pedp-billing-api] Database pool and monitoring clients closed cleanly.');
      process.exit(0);
    } catch (err) {
      console.error('[pedp-billing-api] Error during shutdown:', err.message);
      process.exit(1);
    }
  };
  if (server) {
    server.close(finalize);
  } else {
    await finalize();
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

startServer();
