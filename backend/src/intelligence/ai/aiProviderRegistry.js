/**
 * PEDP P6 — Extensible AI Provider Registry
 */

const { OpenAiCompatibleAiProvider } = require('./aiProvider');

const registry = new Map();

function registerAiProvider(type, factory) {
  registry.set(String(type).toLowerCase(), factory);
}

function createAiProvider(type, options = {}) {
  const key = String(type || 'openai_compatible').toLowerCase();
  const factory = registry.get(key);
  if (!factory) {
    throw new Error(`Unsupported AI provider type: '${type}'`);
  }
  return factory(options);
}

function listAiProviderTypes() {
  return Array.from(registry.keys());
}

// Register default OpenAI-compatible provider (supports OpenAI, Ollama, vLLM, Groq, Azure OpenAI proxies)
registerAiProvider('openai_compatible', (opts) => new OpenAiCompatibleAiProvider(opts));

module.exports = {
  registerAiProvider,
  createAiProvider,
  listAiProviderTypes,
};
