const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  validateListClaimsQuery,
  validateCreateClaimBody,
  validateUpdateClaimBody,
} = require('../../src/validators/claimValidator');
const {
  validateListPaymentsQuery,
  validateCreatePaymentBody,
  validateFinancialReportQuery,
} = require('../../src/validators/paymentValidator');
const { generateSyntheticClaims, generateSyntheticPayments, createRng } = require('../../src/db/seed');

describe('Claim Validators', () => {
  it('applies defaults for empty list query', () => {
    const result = validateListClaimsQuery({});
    assert.equal(result.page, 1);
    assert.equal(result.limit, 20);
    assert.equal(result.sortColumn, 'submission_date');
    assert.equal(result.sortOrder, 'DESC');
  });

  it('rejects out-of-range pagination and invalid status', () => {
    assert.throws(
      () => validateListClaimsQuery({ page: '0', limit: '500', claimStatus: 'BOGUS' }),
      (err) => err.statusCode === 400 && err.details.length === 3
    );
  });

  it('validates and normalizes create claim payload', () => {
    const result = validateCreateClaimBody({
      accountId: 'acc-syn-0001',
      funderId: 'fnd-syn-01',
      providerId: 'prv-syn-001',
      billingCode: 'bill-1001',
      claimAmount: 245.556,
      submissionDate: '2026-01-15',
    });

    assert.equal(result.accountId, 'ACC-SYN-0001');
    assert.equal(result.funderId, 'FND-SYN-01');
    assert.equal(result.providerId, 'PRV-SYN-001');
    assert.equal(result.billingCode, 'BILL-1001');
    assert.equal(result.claimAmount, 245.56);
    assert.equal(result.claimStatus, 'SUBMITTED');
  });

  it('rejects negative claimAmount and invalid date', () => {
    assert.throws(
      () =>
        validateCreateClaimBody({
          accountId: 'ACC-SYN-0001',
          funderId: 'FND-SYN-01',
          providerId: 'PRV-SYN-001',
          billingCode: 'BILL-1001',
          claimAmount: -50,
          submissionDate: '2026-02-31',
        }),
      (err) => err.statusCode === 400
    );
  });

  it('requires at least one updatable field on PUT', () => {
    assert.throws(
      () => validateUpdateClaimBody({}),
      (err) => err.statusCode === 400
    );
  });
});

describe('Payment & Report Validators', () => {
  it('validates list payments query', () => {
    const result = validateListPaymentsQuery({
      page: '2',
      limit: '50',
      claimId: 'clm-syn-000001',
      paymentStatus: 'completed',
      sortBy: 'paymentAmount',
      sortOrder: 'asc',
    });
    assert.equal(result.page, 2);
    assert.equal(result.limit, 50);
    assert.equal(result.claimId, 'CLM-SYN-000001');
    assert.equal(result.paymentStatus, 'COMPLETED');
    assert.equal(result.sortColumn, 'payment_amount');
    assert.equal(result.sortOrder, 'ASC');
  });

  it('validates create payment payload', () => {
    const result = validateCreatePaymentBody({
      claimId: 'clm-syn-000001',
      paymentAmount: 150.25,
      paymentDate: '2026-01-20',
    });
    assert.equal(result.claimId, 'CLM-SYN-000001');
    assert.equal(result.paymentAmount, 150.25);
    assert.equal(result.paymentStatus, 'COMPLETED');
  });

  it('rejects inverted date range in financial report query', () => {
    assert.throws(
      () => validateFinancialReportQuery({ fromDate: '2026-05-01', toDate: '2026-01-01' }),
      (err) => err.statusCode === 400
    );
  });
});

describe('Synthetic Data Generator', () => {
  it('generates deterministic synthetic claims and payments with valid formats', () => {
    const rng = createRng(12345);
    const claims = generateSyntheticClaims(100, rng);
    const payments = generateSyntheticPayments(50, claims, rng);

    assert.equal(claims.length, 100);
    assert.equal(payments.length, 50);
    assert.match(claims[0].claimId, /^CLM-SYN-\d{6}$/);
    assert.match(claims[0].accountId, /^ACC-SYN-\d{4}$/);
    assert.match(payments[0].paymentId, /^PAY-SYN-\d{6}$/);

    const claimIds = new Set(claims.map((c) => c.claimId));
    for (const payment of payments) {
      assert.ok(claimIds.has(payment.claimId), 'Payment references an existing synthetic claim');
      assert.ok(payment.paymentAmount > 0);
    }
  });
});
