/**
 * PEDP P5 — Observability Provider Health & Operational Diagnostics Service
 */

const { getObservabilityConfig } = require('./observabilityConfig');
const { createProviderInstance } = require('./observabilityRegistry');
const { getOrCreateCircuitBreaker, getAllCircuitBreakerStatuses } = require('./telemetryCollector');
const { nodeRuntimeAgent } = require('./agent/nodeRuntimeAgent');
const repository = require('./observabilityRepository');

async function checkProviderHealth(idOrKey, { fetchImpl = null, discover = true, pool = null } = {}) {
  const bundle = await repository.getProviderWithSecretsInternal(idOrKey, { pool });
  if (!bundle) {
    // Delegate to repository.getProvider to throw canonical NotFoundError
    await repository.getProvider(idOrKey, { pool });
  }
  const { provider: providerMeta, credentials } = bundle;
  const obsCfg = getObservabilityConfig();
  const cb = getOrCreateCircuitBreaker(providerMeta.providerKey, obsCfg);
  const instance = createProviderInstance(providerMeta, {
    credentials,
    obsConfig: obsCfg,
    fetchImpl,
    circuitBreaker: cb,
  });

  const health = await instance.checkHealth();
  const capabilities = discover ? instance.getSupportedCapabilities() : null;
  const updatedProvider = await repository.updateProviderHealth(providerMeta.id, health, capabilities, { pool });

  return {
    provider: updatedProvider,
    health,
  };
}

async function getObservabilityOperationalHealth({ pool = null } = {}) {
  const providers = await repository.listProviders({ includeArchived: false, pool });
  const circuitStates = getAllCircuitBreakerStatuses();

  const healthyCount = providers.filter((p) => p.healthStatus === 'healthy').length;
  const unhealthyCount = providers.filter((p) => p.healthStatus === 'unhealthy').length;

  return {
    status:
      providers.length === 0
        ? 'unconfigured'
        : unhealthyCount === providers.length
          ? 'unhealthy'
          : unhealthyCount > 0
            ? 'degraded'
            : 'healthy',
    providerCount: providers.length,
    healthyProviderCount: healthyCount,
    unhealthyProviderCount: unhealthyCount,
    providers: providers.map((p) => ({
      id: p.id,
      providerKey: p.providerKey,
      providerType: p.providerType,
      displayName: p.displayName,
      site: p.site,
      healthStatus: p.healthStatus,
      lastHealthCheckAt: p.lastHealthCheckAt,
      lastHealthError: p.lastHealthError,
      circuitBreaker: circuitStates[p.providerKey] || { state: 'CLOSED', consecutiveFailures: 0 },
    })),
    platformRuntimeAgent: nodeRuntimeAgent.getSnapshot(),
  };
}

module.exports = {
  checkProviderHealth,
  getObservabilityOperationalHealth,
};
