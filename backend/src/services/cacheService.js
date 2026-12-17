/**
 * PEDP Performance Optimization Cache Service
 *
 * Supports optional Redis (`--profile cache`) with automatic, zero-crash
 * in-memory TTL fallback so optimization demonstrations work both with and
 * without the Redis container.
 */

const config = require('../config/env');

class ReportCacheService {
  constructor() {
    this.enabled = Boolean(config.cache.enabled);
    this.ttlSeconds = config.cache.ttlSeconds || 30;
    this.memoryStore = new Map();
    this.redisClient = null;
    this.redisConnected = false;
    this.stats = {
      hits: 0,
      misses: 0,
      sets: 0,
      invalidations: 0,
    };
  }

  async initRedisIfConfigured() {
    if (!config.cache.redisHost || this.redisClient) return;
    try {
      // eslint-disable-next-line global-require
      const { createClient } = require('redis');
      const client = createClient({
        socket: {
          host: config.cache.redisHost,
          port: config.cache.redisPort,
          connectTimeout: 2000,
          reconnectStrategy: (retries) => (retries > 3 ? false : 1000),
        },
      });
      client.on('error', () => {
        this.redisConnected = false;
      });
      client.on('ready', () => {
        this.redisConnected = true;
      });
      await client.connect();
      this.redisClient = client;
      this.redisConnected = true;
      console.log(
        `[pedp-cache] Connected to Redis at ${config.cache.redisHost}:${config.cache.redisPort}`
      );
    } catch (err) {
      this.redisConnected = false;
      this.redisClient = null;
      console.log(
        `[pedp-cache] Redis unavailable (${err.message}); using in-memory TTL fallback when caching is enabled.`
      );
    }
  }

  configure({ enabled, ttlSeconds }) {
    if (typeof enabled === 'boolean') {
      this.enabled = enabled;
    }
    if (ttlSeconds !== undefined) {
      const parsed = Number.parseInt(ttlSeconds, 10);
      if (Number.isInteger(parsed) && parsed >= 5 && parsed <= 300) {
        this.ttlSeconds = parsed;
      }
    }
    if (!this.enabled) {
      this.memoryStore.clear();
    }
    return this.getStatus();
  }

  async get(key) {
    if (!this.enabled) return null;

    if (this.redisClient && this.redisConnected) {
      try {
        const raw = await this.redisClient.get(key);
        if (raw) {
          this.stats.hits += 1;
          return JSON.parse(raw);
        }
        this.stats.misses += 1;
        return null;
      } catch (_) {
        this.redisConnected = false;
      }
    }

    const entry = this.memoryStore.get(key);
    if (entry && entry.expiresAt > Date.now()) {
      this.stats.hits += 1;
      return entry.value;
    }
    if (entry) {
      this.memoryStore.delete(key);
    }
    this.stats.misses += 1;
    return null;
  }

  async set(key, value) {
    if (!this.enabled) return;
    this.stats.sets += 1;

    if (this.redisClient && this.redisConnected) {
      try {
        await this.redisClient.set(key, JSON.stringify(value), { EX: this.ttlSeconds });
        return;
      } catch (_) {
        this.redisConnected = false;
      }
    }

    // Keep memory cache strictly bounded
    if (this.memoryStore.size >= 500) {
      const firstKey = this.memoryStore.keys().next().value;
      this.memoryStore.delete(firstKey);
    }
    this.memoryStore.set(key, {
      value,
      expiresAt: Date.now() + this.ttlSeconds * 1000,
    });
  }

  async invalidatePrefix(prefix = 'pedp:report:') {
    this.stats.invalidations += 1;
    for (const key of this.memoryStore.keys()) {
      if (key.startsWith(prefix)) {
        this.memoryStore.delete(key);
      }
    }
    if (this.redisClient && this.redisConnected) {
      try {
        const keys = await this.redisClient.keys(`${prefix}*`);
        if (keys.length > 0) {
          await this.redisClient.del(keys);
        }
      } catch (_) {
        this.redisConnected = false;
      }
    }
  }

  resetStats() {
    this.stats = { hits: 0, misses: 0, sets: 0, invalidations: 0 };
  }

  getStatus() {
    const total = this.stats.hits + this.stats.misses;
    const hitRatePct = total > 0 ? Number(((this.stats.hits / total) * 100).toFixed(2)) : 0;
    return {
      enabled: this.enabled,
      ttlSeconds: this.ttlSeconds,
      backend: this.redisConnected ? 'redis' : 'in-memory-fallback',
      redisConnected: this.redisConnected,
      entriesInMemory: this.memoryStore.size,
      ...this.stats,
      hitRatePct,
    };
  }

  async close() {
    this.memoryStore.clear();
    if (this.redisClient) {
      try {
        await this.redisClient.quit();
      } catch (_) {
        // ignore close error
      }
      this.redisClient = null;
      this.redisConnected = false;
    }
  }
}

const reportCache = new ReportCacheService();

module.exports = {
  ReportCacheService,
  reportCache,
};
