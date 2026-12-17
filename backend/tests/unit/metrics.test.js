const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { computePercentile, MetricsCollector } = require('../../src/middleware/metrics');

describe('Metrics Collector', () => {
  it('computes percentiles accurately', () => {
    const samples = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    assert.equal(computePercentile(samples, 90), 90);
    assert.equal(computePercentile(samples, 95), 100);
    assert.equal(computePercentile([], 95), 0);
  });

  it('tracks request counts, errors, and status codes', () => {
    const collector = new MetricsCollector();
    const mw = collector.middleware();

    const listeners = [];
    const req = { method: 'GET', baseUrl: '/api/claims', route: { path: '/' } };
    const res = {
      statusCode: 200,
      on: (event, cb) => {
        if (event === 'finish') listeners.push(cb);
      },
    };

    mw(req, res, () => {});
    assert.equal(collector.activeRequests, 1);
    listeners.forEach((cb) => cb());
    assert.equal(collector.activeRequests, 0);

    const snapshot = collector.getSnapshot();
    assert.equal(snapshot.http.totalRequests, 1);
    assert.equal(snapshot.http.errorCount, 0);
    assert.equal(snapshot.http.statusCodes['200'], 1);
    assert.ok(snapshot.http.endpoints['GET /api/claims/']);
  });
});
