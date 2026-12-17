/**
 * PEDP P5 — Extensible Observability Provider Registry
 *
 * Registers provider factories by providerType without coupling core services
 * to any specific vendor implementation.
 */

const { BaseObservabilityProvider } = require('./observabilityProvider');
const { ObservabilityValidationError } = require('./observabilityErrors');

const providerFactories = new Map();

function registerProviderFactory(providerType, factoryFn, metadata = {}) {
  const key = String(providerType || '').trim().toLowerCase();
  if (!key) {
    throw new ObservabilityValidationError('providerType is required to register an observability provider');
  }
  if (typeof factoryFn !== 'function') {
    throw new ObservabilityValidationError(`Provider factory for '${key}' must be a function`);
  }
  providerFactories.set(key, {
    providerType: key,
    factoryFn,
    metadata: {
      displayName: metadata.displayName || key,
      supportedSites: metadata.supportedSites || [],
      capabilities: metadata.capabilities || {},
      implemented: metadata.implemented !== false,
    },
  });
}

function createProviderInstance(providerRecord, runtimeOptions = {}) {
  const key = String(providerRecord?.providerType || providerRecord?.provider_type || '').trim().toLowerCase();
  const entry = providerFactories.get(key);
  if (!entry) {
    throw new ObservabilityValidationError(
      `Unsupported observability provider type '${key}'. Registered types: ${Array.from(providerFactories.keys()).join(', ') || 'none'}`
    );
  }
  const instance = entry.factoryFn(providerRecord, runtimeOptions);
  if (!(instance instanceof BaseObservabilityProvider)) {
    throw new ObservabilityValidationError(
      `Provider factory '${key}' did not return a BaseObservabilityProvider instance`
    );
  }
  return instance;
}

function hasProviderType(providerType) {
  return providerFactories.has(String(providerType || '').trim().toLowerCase());
}

function listRegisteredProviderTypes() {
  return Array.from(providerFactories.values()).map((entry) => ({
    providerType: entry.providerType,
    ...entry.metadata,
  }));
}

function unregisterProviderFactoryForTesting(providerType) {
  providerFactories.delete(String(providerType || '').trim().toLowerCase());
}

module.exports = {
  registerProviderFactory,
  createProviderInstance,
  hasProviderType,
  listRegisteredProviderTypes,
  unregisterProviderFactoryForTesting,
};
