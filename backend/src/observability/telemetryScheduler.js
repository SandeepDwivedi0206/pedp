/**
 * PEDP P5 — Controlled Telemetry Collection Scheduler
 *
 * Manages bounded background telemetry collection during active JMeter runs and
 * clean final collection upon run completion — completely decoupled from JMeter
 * process execution and graceful on server shutdown.
 */

const { getObservabilityConfig } = require('./observabilityConfig');
const { isDbPersistenceEnabled } = require('../persistence/persistenceState');
const repository = require('./observabilityRepository');
const { collectTelemetryForRun } = require('./telemetryCollector');

class TelemetryScheduler {
  constructor() {
    this.activeTimers = new Map();
    this.shuttingDown = false;
    this.pendingPromises = new Set();
  }

  _track(promise) {
    this.pendingPromises.add(promise);
    promise.finally(() => this.pendingPromises.delete(promise));
    return promise;
  }

  /**
   * Called asynchronously when a PEDP run enters RUNNING state.
   * Starts a controlled periodic collection timer if active mappings exist.
   */
  onRunStarted(runRecord, options = {}) {
    if (this.shuttingDown || !runRecord?.runId) return;
    if (!options.pool && !isDbPersistenceEnabled()) return;

    const runId = runRecord.runId;
    if (this.activeTimers.has(runId)) return;

    const obsCfg = getObservabilityConfig(options.obsConfigOverrides || {});
    const timer = setInterval(() => {
      if (this.shuttingDown) return;
      this._track(
        this.triggerCollectionForRun(runRecord, {
          triggerSource: 'scheduled',
          includeTraces: false,
          ...options,
        }).catch(() => {})
      );
    }, obsCfg.collectionIntervalMs);

    if (typeof timer.unref === 'function') timer.unref();
    this.activeTimers.set(runId, timer);
  }

  /**
   * Called asynchronously when a PEDP run reaches COMPLETED, FAILED, or CANCELLED.
   * Stops periodic polling and performs one final correlated collection for the full run window.
   */
  onRunCompleted(runRecord, options = {}) {
    if (!runRecord?.runId) return Promise.resolve([]);
    const runId = runRecord.runId;
    const timer = this.activeTimers.get(runId);
    if (timer) {
      clearInterval(timer);
      this.activeTimers.delete(runId);
    }

    if (this.shuttingDown) return Promise.resolve([]);
    if (!options.pool && !isDbPersistenceEnabled()) return Promise.resolve([]);

    return this._track(
      this.triggerCollectionForRun(runRecord, {
        triggerSource: 'lifecycle_complete',
        includeTraces: true,
        ...options,
      }).catch(() => [])
    );
  }

  async triggerCollectionForRun(runRecord, options = {}) {
    const applicationId = runRecord?.applicationId || runRecord?.appId || 'sample-billing';
    const environmentId = runRecord?.environmentId || null;

    const mappings = await repository.listMappings({
      applicationId,
      environmentId,
      pool: options.pool || null,
    });

    if (!mappings || mappings.length === 0) {
      return [];
    }

    const results = [];
    for (const mapping of mappings) {
      if (options.providerId && Number(mapping.providerId) !== Number(options.providerId)) continue;
      const r = await collectTelemetryForRun({
        runRecord,
        mapping,
        triggerSource: options.triggerSource || 'manual',
        includeTraces: options.includeTraces !== false,
        obsConfigOverrides: options.obsConfigOverrides || {},
        fetchImpl: options.fetchImpl || null,
        pool: options.pool || null,
        swallowErrors: true,
      });
      results.push(r);
    }
    return results;
  }

  async shutdown() {
    this.shuttingDown = true;
    for (const timer of this.activeTimers.values()) {
      clearInterval(timer);
    }
    this.activeTimers.clear();
    if (this.pendingPromises.size > 0) {
      await Promise.race([
        Promise.allSettled(Array.from(this.pendingPromises)),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
    }
  }

  resetForTesting() {
    for (const timer of this.activeTimers.values()) {
      clearInterval(timer);
    }
    this.activeTimers.clear();
    this.shuttingDown = false;
  }
}

const telemetryScheduler = new TelemetryScheduler();

module.exports = {
  TelemetryScheduler,
  telemetryScheduler,
};
