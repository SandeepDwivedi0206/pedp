const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const app = require('../../src/app');
const config = require('../../src/config/env');
const db = require('../../src/db/pool');
const bottleneckService = require('../../src/services/bottleneckService');
const { reportCache } = require('../../src/services/cacheService');

const ADMIN_TOKEN = config.security.adminApiToken;

describe('Controlled Bottleneck Simulation & Optimizations (Sprint 5)', () => {
  afterEach(() => {
    bottleneckService.resetAll();
    reportCache.configure({ enabled: false });
    reportCache.resetStats();
  });

  it('starts with all 5 bottleneck simulations disabled by default', async () => {
    const res = await request(app).get('/api/admin/bottlenecks');
    assert.equal(res.status, 200);
    assert.equal(res.body.data.activeCount, 0);
    assert.deepEqual(res.body.data.activeSimulations, []);
  });

  it('requires X-PEDP-Admin-Token and validates bounds on PUT /api/admin/bottlenecks', async () => {
    const unauth = await request(app)
      .put('/api/admin/bottlenecks')
      .send({ artificialLatency: { enabled: true, delayMs: 100 } });
    assert.equal(unauth.status, 403);

    const invalid = await request(app)
      .put('/api/admin/bottlenecks')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({ errorInjection: { enabled: true, errorRatePct: 250, statusCode: 200 } });
    assert.equal(invalid.status, 400);
  });

  it('blocks bottleneck mutations when NODE_ENV=production without explicit demo opt-in', () => {
    const origEnv = process.env.NODE_ENV;
    const origAllow = process.env.ENABLE_BOTTLENECK_SIMULATION;
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.ENABLE_BOTTLENECK_SIMULATION;
      assert.equal(bottleneckService.isSimulationAllowed(), false);
      assert.throws(
        () => bottleneckService.updateState({ cpuBurn: { enabled: true, durationMs: 20 } }),
        (err) => err.statusCode === 403
      );
    } finally {
      process.env.NODE_ENV = origEnv;
      if (origAllow !== undefined) process.env.ENABLE_BOTTLENECK_SIMULATION = origAllow;
    }
  });

  it('injects controlled errors on Billing APIs while keeping /health and /api/metrics unaffected', async () => {
    db.setPool({
      query: async () => ({ rows: [{ ok: 1 }] }),
      totalCount: 1,
      idleCount: 1,
      waitingCount: 0,
    });

    const enableRes = await request(app)
      .put('/api/admin/bottlenecks')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({ errorInjection: { enabled: true, errorRatePct: 100, statusCode: 503 } });
    assert.equal(enableRes.status, 200);
    assert.equal(enableRes.body.data.activeCount, 1);

    const claimRes = await request(app).get('/api/claims');
    assert.equal(claimRes.status, 503);
    assert.equal(claimRes.headers['x-pedp-simulated-error'], 'true');
    assert.equal(claimRes.body.simulated, true);

    const healthRes = await request(app).get('/health');
    assert.equal(healthRes.status, 200);

    const metricsRes = await request(app).get('/api/metrics');
    assert.equal(metricsRes.status, 200);
    assert.equal(metricsRes.body.bottlenecks.activeCount, 1);

    const resetRes = await request(app)
      .post('/api/admin/bottlenecks/reset')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN);
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.body.data.activeCount, 0);
  });

  it('applies artificial latency and CPU burn safely within configured bounds', async () => {
    db.setPool({
      query: async (sql) => {
        if (sql.includes('COUNT(*)')) return { rows: [{ total: '0' }] };
        return { rows: [] };
      },
      totalCount: 1,
      idleCount: 1,
      waitingCount: 0,
    });

    await request(app)
      .put('/api/admin/bottlenecks')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        artificialLatency: { enabled: true, delayMs: 40, jitterMs: 0 },
        cpuBurn: { enabled: true, durationMs: 15 },
      });

    const start = Date.now();
    const res = await request(app).get('/api/claims');
    const elapsed = Date.now() - start;

    assert.equal(res.status, 200);
    assert.ok(elapsed >= 45, `Expected combined delay >= 45ms, got ${elapsed}ms`);
    assert.ok(res.headers['x-pedp-active-simulations'].includes('artificialLatency'));
    assert.ok(res.headers['x-pedp-active-simulations'].includes('cpuBurn'));
  });

  it('caches GET /api/reports/financial responses when optimization cache is enabled', async () => {
    let queryCalls = 0;
    db.setPool({
      query: async (sql) => {
        queryCalls += 1;
        if (sql.includes('total_claims')) {
          return { rows: [{ total_claims: '10', total_claim_amount: '1000', average_claim_amount: '100' }] };
        }
        if (sql.includes('total_payments')) {
          return { rows: [{ total_payments: '5', total_paid_amount: '500', in_flight_payment_amount: '0' }] };
        }
        return { rows: [] };
      },
      totalCount: 1,
      idleCount: 1,
      waitingCount: 0,
    });

    const toggleRes = await request(app)
      .post('/api/admin/optimizations/cache')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({ enabled: true, ttlSeconds: 30 });
    assert.equal(toggleRes.status, 200);
    assert.equal(toggleRes.body.data.enabled, true);

    const first = await request(app).get('/api/reports/financial?fromDate=2025-01-01&toDate=2025-12-31');
    assert.equal(first.status, 200);
    assert.equal(first.headers['x-pedp-cache'], 'MISS');
    const callsAfterFirst = queryCalls;

    const second = await request(app).get('/api/reports/financial?fromDate=2025-01-01&toDate=2025-12-31');
    assert.equal(second.status, 200);
    assert.equal(second.headers['x-pedp-cache'], 'HIT');
    assert.equal(second.body.cached, true);
    assert.equal(queryCalls, callsAfterFirst, 'Cache HIT must avoid hitting PostgreSQL');
  });
});
