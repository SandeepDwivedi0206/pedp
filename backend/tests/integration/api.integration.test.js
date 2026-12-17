const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const BASE_URL = process.env.API_BASE_URL || 'http://localhost:3001';

async function apiFetch(path, options = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const body = await res.json();
  return { status: res.status, body };
}

describe('Billing API Live Integration Tests', () => {
  let createdClaimId;

  it('GET /health reports healthy service and PostgreSQL connectivity', async () => {
    const { status, body } = await apiFetch('/health');
    assert.equal(status, 200);
    assert.equal(body.status, 'ok');
    assert.equal(body.database.status, 'up');
  });

  it('GET /api/claims confirms >= 10,000 seeded synthetic claims', async () => {
    const { status, body } = await apiFetch('/api/claims?page=1&limit=10');
    assert.equal(status, 200);
    assert.ok(body.pagination.total >= 10000, `Expected >=10000 claims, got ${body.pagination.total}`);
    assert.equal(body.data.length, 10);
  });

  it('GET /api/payments confirms >= 5,000 seeded synthetic payments', async () => {
    const { status, body } = await apiFetch('/api/payments?page=1&limit=10');
    assert.equal(status, 200);
    assert.ok(
      body.pagination.total >= 5000,
      `Expected >=5000 payments, got ${body.pagination.total}`
    );
    assert.equal(body.data.length, 10);
  });

  it('POST /api/claims -> GET /api/claims/:id -> PUT /api/claims/:id -> POST /api/payments full lifecycle', async () => {
    const createRes = await apiFetch('/api/claims', {
      method: 'POST',
      body: JSON.stringify({
        accountId: 'ACC-SYN-0001',
        funderId: 'FND-SYN-01',
        providerId: 'PRV-SYN-001',
        billingCode: 'BILL-1001',
        claimAmount: 600.0,
        submissionDate: '2026-01-15',
      }),
    });
    assert.equal(createRes.status, 201);
    createdClaimId = createRes.body.data.claimId;
    assert.ok(createdClaimId);

    const getRes = await apiFetch(`/api/claims/${createdClaimId}`);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body.data.claimId, createdClaimId);

    const updateRes = await apiFetch(`/api/claims/${createdClaimId}`, {
      method: 'PUT',
      body: JSON.stringify({ claimStatus: 'APPROVED' }),
    });
    assert.equal(updateRes.status, 200);
    assert.equal(updateRes.body.data.claimStatus, 'APPROVED');

    // Partial payment -> PARTIALLY_PAID
    const pay1 = await apiFetch('/api/payments', {
      method: 'POST',
      body: JSON.stringify({
        claimId: createdClaimId,
        paymentAmount: 250.0,
        paymentStatus: 'COMPLETED',
        paymentDate: '2026-01-20',
      }),
    });
    assert.equal(pay1.status, 201);
    assert.equal(pay1.body.claimSummary.claimStatus, 'PARTIALLY_PAID');
    assert.equal(pay1.body.claimSummary.remainingBalance, 350);

    // Remaining payment -> PAID
    const pay2 = await apiFetch('/api/payments', {
      method: 'POST',
      body: JSON.stringify({
        claimId: createdClaimId,
        paymentAmount: 350.0,
        paymentStatus: 'COMPLETED',
        paymentDate: '2026-01-22',
      }),
    });
    assert.equal(pay2.status, 201);
    assert.equal(pay2.body.claimSummary.claimStatus, 'PAID');
    assert.equal(pay2.body.claimSummary.remainingBalance, 0);
  });

  it('GET /api/reports/financial returns non-empty aggregations', async () => {
    const { status, body } = await apiFetch('/api/reports/financial');
    assert.equal(status, 200);
    assert.ok(body.data.summary.totalClaims >= 10000);
    assert.ok(body.data.summary.totalPayments >= 5000);
    assert.ok(body.data.claimsByStatus.length > 0);
    assert.ok(body.data.topFunders.length > 0);
    assert.ok(body.data.topBillingCodes.length > 0);
  });

  it('GET /api/metrics returns live HTTP and database metrics', async () => {
    const { status, body } = await apiFetch('/api/metrics');
    assert.equal(status, 200);
    assert.ok(body.http.totalRequests >= 1);
    assert.ok(body.database.queries.totalQueries >= 1);
    assert.equal(body.monitoring.datadog.mode, 'local-fallback');
  });
});
