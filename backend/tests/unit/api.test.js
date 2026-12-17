process.env.NODE_ENV = 'test';

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const db = require('../../src/db/pool');
const { metricsCollector } = require('../../src/middleware/metrics');
const app = require('../../src/app');

function createMockPool(handlers) {
  return {
    totalCount: 5,
    idleCount: 4,
    waitingCount: 0,
    query: async (sql, params) => handlers.query(sql, params),
    connect: async () => ({
      query: async (sql, params) => handlers.query(sql, params),
      release: () => {},
    }),
    end: async () => {},
  };
}

describe('Billing API Endpoints (Unit / Mocked DB)', () => {
  beforeEach(() => {
    metricsCollector.reset();
    db.resetQueryStats();
  });

  after(() => {
    db.setPool(null);
  });

  it('GET /health returns 200 when database is reachable', async () => {
    db.setPool(
      createMockPool({
        query: async () => ({ rows: [{ ok: 1 }] }),
      })
    );

    const res = await request(app).get('/health');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'ok');
    assert.equal(res.body.database.status, 'up');
    assert.equal(typeof res.body.uptimeSeconds, 'number');
  });

  it('GET /api/claims returns paginated claims with camelCase fields', async () => {
    const sampleRow = {
      id: 1,
      claim_id: 'CLM-SYN-000001',
      account_id: 'ACC-SYN-0001',
      funder_id: 'FND-SYN-01',
      provider_id: 'PRV-SYN-001',
      billing_code: 'BILL-1001',
      claim_amount: '450.75',
      claim_status: 'SUBMITTED',
      submission_date: '2026-01-10',
      created_at: '2026-01-10T10:00:00.000Z',
      updated_at: '2026-01-10T10:00:00.000Z',
    };

    db.setPool(
      createMockPool({
        query: async (sql) => {
          if (sql.includes('COUNT(*)')) {
            return { rows: [{ total: '1' }] };
          }
          return { rows: [sampleRow] };
        },
      })
    );

    const res = await request(app).get('/api/claims?page=1&limit=10&claimStatus=SUBMITTED');
    assert.equal(res.status, 200);
    assert.equal(res.body.data.length, 1);
    assert.equal(res.body.data[0].claimId, 'CLM-SYN-000001');
    assert.equal(res.body.data[0].claimAmount, 450.75);
    assert.equal(res.body.pagination.total, 1);
  });

  it('GET /api/claims/:id returns 404 when claim does not exist', async () => {
    db.setPool(
      createMockPool({
        query: async () => ({ rows: [] }),
      })
    );

    const res = await request(app).get('/api/claims/CLM-SYN-999999');
    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, 'NOT_FOUND');
  });

  it('POST /api/claims creates a claim and returns 201', async () => {
    db.setPool(
      createMockPool({
        query: async (_sql, params) => ({
          rows: [
            {
              id: 101,
              claim_id: params[0],
              account_id: params[1],
              funder_id: params[2],
              provider_id: params[3],
              billing_code: params[4],
              claim_amount: String(params[5]),
              claim_status: params[6],
              submission_date: params[7],
              created_at: '2026-02-01T00:00:00.000Z',
              updated_at: '2026-02-01T00:00:00.000Z',
            },
          ],
        }),
      })
    );

    const res = await request(app).post('/api/claims').send({
      accountId: 'ACC-SYN-0002',
      funderId: 'FND-SYN-02',
      providerId: 'PRV-SYN-002',
      billingCode: 'BILL-1002',
      claimAmount: 825.5,
      submissionDate: '2026-02-01',
    });

    assert.equal(res.status, 201);
    assert.match(res.body.data.claimId, /^CLM-SYN-/);
    assert.equal(res.body.data.claimAmount, 825.5);
  });

  it('PUT /api/claims/:id updates claim status and returns 200', async () => {
    db.setPool(
      createMockPool({
        query: async () => ({
          rows: [
            {
              id: 1,
              claim_id: 'CLM-SYN-000001',
              account_id: 'ACC-SYN-0001',
              funder_id: 'FND-SYN-01',
              provider_id: 'PRV-SYN-001',
              billing_code: 'BILL-1001',
              claim_amount: '450.75',
              claim_status: 'APPROVED',
              submission_date: '2026-01-10',
              created_at: '2026-01-10T10:00:00.000Z',
              updated_at: '2026-01-11T10:00:00.000Z',
            },
          ],
        }),
      })
    );

    const res = await request(app)
      .put('/api/claims/CLM-SYN-000001')
      .send({ claimStatus: 'APPROVED' });

    assert.equal(res.status, 200);
    assert.equal(res.body.data.claimStatus, 'APPROVED');
  });

  it('POST /api/payments records payment in transaction and updates claim status to PAID', async () => {
    let statusUpdatedTo = null;

    db.setPool(
      createMockPool({
        query: async (sql, params) => {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
            return { rows: [] };
          }
          if (sql.includes('FOR UPDATE')) {
            return {
              rows: [
                {
                  id: 1,
                  claim_id: 'CLM-SYN-000001',
                  claim_amount: '500.00',
                  claim_status: 'APPROVED',
                },
              ],
            };
          }
          if (sql.includes('INSERT INTO payments')) {
            return {
              rows: [
                {
                  id: 55,
                  payment_id: params[0],
                  claim_id: params[1],
                  payment_amount: String(params[2]),
                  payment_status: params[3],
                  payment_date: params[4],
                  created_at: '2026-02-02T00:00:00.000Z',
                },
              ],
            };
          }
          if (sql.includes('SUM(payment_amount)')) {
            return { rows: [{ total_paid: '500.00' }] };
          }
          if (sql.includes('UPDATE claims SET claim_status')) {
            statusUpdatedTo = params[0];
            return { rows: [] };
          }
          return { rows: [] };
        },
      })
    );

    const res = await request(app).post('/api/payments').send({
      claimId: 'CLM-SYN-000001',
      paymentAmount: 500,
      paymentStatus: 'COMPLETED',
      paymentDate: '2026-02-02',
    });

    assert.equal(res.status, 201);
    assert.equal(res.body.data.paymentAmount, 500);
    assert.equal(res.body.claimSummary.claimStatus, 'PAID');
    assert.equal(res.body.claimSummary.remainingBalance, 0);
    assert.equal(statusUpdatedTo, 'PAID');
  });

  it('GET /api/reports/financial returns aggregated summary', async () => {
    db.setPool(
      createMockPool({
        query: async (sql) => {
          if (sql.includes('AVG(c.claim_amount)')) {
            return {
              rows: [
                {
                  total_claims: '10000',
                  total_claim_amount: '42000000.00',
                  average_claim_amount: '4200.00',
                },
              ],
            };
          }
          if (sql.includes('in_flight_payment_amount')) {
            return {
              rows: [
                {
                  total_payments: '5000',
                  total_paid_amount: '15000000.00',
                  in_flight_payment_amount: '500000.00',
                },
              ],
            };
          }
          if (sql.includes('GROUP BY c.claim_status')) {
            return {
              rows: [{ claim_status: 'PAID', claim_count: '3600', total_amount: '15000000.00' }],
            };
          }
          if (sql.includes('GROUP BY p.payment_status')) {
            return {
              rows: [
                { payment_status: 'COMPLETED', payment_count: '4000', total_amount: '15000000.00' },
              ],
            };
          }
          if (sql.includes('GROUP BY c.funder_id')) {
            return {
              rows: [{ funder_id: 'FND-SYN-01', claim_count: '500', total_billed: '2100000.00' }],
            };
          }
          if (sql.includes('GROUP BY c.billing_code')) {
            return {
              rows: [
                {
                  billing_code: 'BILL-1001',
                  claim_count: '200',
                  total_billed: '840000.00',
                  avg_amount: '4200.00',
                },
              ],
            };
          }
          return { rows: [] };
        },
      })
    );

    const res = await request(app).get('/api/reports/financial');
    assert.equal(res.status, 200);
    assert.equal(res.body.data.summary.totalClaims, 10000);
    assert.equal(res.body.data.summary.totalPayments, 5000);
    assert.equal(res.body.data.topFunders[0].funderId, 'FND-SYN-01');
  });

  it('GET /api/metrics returns runtime, HTTP, DB, and Datadog fallback telemetry', async () => {
    db.setPool(
      createMockPool({
        query: async () => ({ rows: [{ ok: 1 }] }),
      })
    );

    await request(app).get('/health');
    const res = await request(app).get('/api/metrics');
    assert.equal(res.status, 200);
    assert.equal(res.body.monitoring.datadog.mode, 'local-fallback');
    assert.ok(res.body.http.totalRequests >= 1);
    assert.equal(res.body.database.pool.totalCount, 5);
  });
});
