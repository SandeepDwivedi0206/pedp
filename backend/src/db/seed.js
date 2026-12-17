const config = require('../config/env');
const db = require('./pool');

// Deterministic PRNG (Mulberry32) so synthetic datasets are reproducible
function createRng(seed = 20260101) {
  let state = seed >>> 0;
  return function next() {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pad(num, width) {
  return String(num).padStart(width, '0');
}

function formatIsoDate(date) {
  return date.toISOString().slice(0, 10);
}

function addDays(baseDate, days) {
  const result = new Date(baseDate.getTime());
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

function pickWeighted(rng, weightedItems) {
  const roll = rng();
  let cumulative = 0;
  for (const item of weightedItems) {
    cumulative += item.weight;
    if (roll <= cumulative) {
      return item.value;
    }
  }
  return weightedItems[weightedItems.length - 1].value;
}

const CLAIM_STATUS_WEIGHTS = [
  { value: 'PAID', weight: 0.36 },
  { value: 'PARTIALLY_PAID', weight: 0.14 },
  { value: 'APPROVED', weight: 0.16 },
  { value: 'IN_REVIEW', weight: 0.14 },
  { value: 'SUBMITTED', weight: 0.12 },
  { value: 'DENIED', weight: 0.05 },
  { value: 'CANCELLED', weight: 0.03 },
];

const PAYMENT_STATUS_WEIGHTS = [
  { value: 'COMPLETED', weight: 0.80 },
  { value: 'PENDING', weight: 0.08 },
  { value: 'PROCESSING', weight: 0.06 },
  { value: 'FAILED', weight: 0.04 },
  { value: 'REFUNDED', weight: 0.02 },
];

const ACCOUNTS = Array.from({ length: 500 }, (_, i) => `ACC-SYN-${pad(i + 1, 4)}`);
const FUNDERS = Array.from({ length: 20 }, (_, i) => `FND-SYN-${pad(i + 1, 2)}`);
const PROVIDERS = Array.from({ length: 100 }, (_, i) => `PRV-SYN-${pad(i + 1, 3)}`);
const BILLING_CODES = Array.from({ length: 50 }, (_, i) => `BILL-${1001 + i}`);

function generateSyntheticClaims(count, rng) {
  const baseDate = new Date('2025-12-15T00:00:00.000Z');
  const claims = new Array(count);

  for (let i = 0; i < count; i += 1) {
    const claimId = `CLM-SYN-${pad(i + 1, 6)}`;
    const accountId = ACCOUNTS[Math.floor(rng() * ACCOUNTS.length)];
    const funderId = FUNDERS[Math.floor(rng() * FUNDERS.length)];
    const providerId = PROVIDERS[Math.floor(rng() * PROVIDERS.length)];
    const billingCode = BILLING_CODES[Math.floor(rng() * BILLING_CODES.length)];
    const claimAmount = Number((45 + rng() * 8455).toFixed(2));
    const claimStatus = pickWeighted(rng, CLAIM_STATUS_WEIGHTS);
    const daysAgo = Math.floor(rng() * 365);
    const submissionDate = addDays(baseDate, -daysAgo);

    claims[i] = {
      claimId,
      accountId,
      funderId,
      providerId,
      billingCode,
      claimAmount,
      claimStatus,
      submissionDate: formatIsoDate(submissionDate),
      submissionDateObj: submissionDate,
    };
  }

  return claims;
}

function generateSyntheticPayments(count, claims, rng) {
  const payableClaims = claims.filter(
    (c) => c.claimStatus !== 'DENIED' && c.claimStatus !== 'CANCELLED'
  );
  const payments = new Array(count);

  for (let i = 0; i < count; i += 1) {
    const targetClaim = payableClaims[i % payableClaims.length];
    const paymentId = `PAY-SYN-${pad(i + 1, 6)}`;
    const paymentStatus = pickWeighted(rng, PAYMENT_STATUS_WEIGHTS);

    let ratio = 1.0;
    if (targetClaim.claimStatus === 'PARTIALLY_PAID') {
      ratio = 0.25 + rng() * 0.55;
    } else if (targetClaim.claimStatus !== 'PAID') {
      ratio = 0.35 + rng() * 0.65;
    }

    const paymentAmount = Number(Math.max(10, targetClaim.claimAmount * ratio).toFixed(2));
    const delayDays = Math.floor(rng() * 35);
    const paymentDate = formatIsoDate(addDays(targetClaim.submissionDateObj, delayDays));

    payments[i] = {
      paymentId,
      claimId: targetClaim.claimId,
      paymentAmount,
      paymentStatus,
      paymentDate,
    };
  }

  return payments;
}

async function insertClaimsInBatches(client, claims, batchSize) {
  for (let offset = 0; offset < claims.length; offset += batchSize) {
    const batch = claims.slice(offset, offset + batchSize);
    const values = [];
    const placeholders = batch.map((row, idx) => {
      const base = idx * 8;
      values.push(
        row.claimId,
        row.accountId,
        row.funderId,
        row.providerId,
        row.billingCode,
        row.claimAmount,
        row.claimStatus,
        row.submissionDate
      );
      return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8})`;
    });

    await client.query(
      `
        INSERT INTO claims (
          claim_id, account_id, funder_id, provider_id,
          billing_code, claim_amount, claim_status, submission_date
        )
        VALUES ${placeholders.join(', ')}
        ON CONFLICT (claim_id) DO NOTHING
      `,
      values
    );
  }
}

async function insertPaymentsInBatches(client, payments, batchSize) {
  for (let offset = 0; offset < payments.length; offset += batchSize) {
    const batch = payments.slice(offset, offset + batchSize);
    const values = [];
    const placeholders = batch.map((row, idx) => {
      const base = idx * 5;
      values.push(
        row.paymentId,
        row.claimId,
        row.paymentAmount,
        row.paymentStatus,
        row.paymentDate
      );
      return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5})`;
    });

    await client.query(
      `
        INSERT INTO payments (
          payment_id, claim_id, payment_amount, payment_status, payment_date
        )
        VALUES ${placeholders.join(', ')}
        ON CONFLICT (payment_id) DO NOTHING
      `,
      values
    );
  }
}

async function runSeed(options = {}) {
  const claimsCount = options.claimsCount ?? config.seed.claimsCount;
  const paymentsCount = options.paymentsCount ?? config.seed.paymentsCount;
  const batchSize = options.batchSize ?? config.seed.batchSize;
  const force = options.force ?? (config.seed.force || process.argv.includes('--force'));

  const startedAt = Date.now();
  const pool = db.getPool();
  const client = await pool.connect();

  try {
    const existingClaims = Number(
      (await client.query('SELECT COUNT(*)::BIGINT AS total FROM claims')).rows[0].total
    );
    const existingPayments = Number(
      (await client.query('SELECT COUNT(*)::BIGINT AS total FROM payments')).rows[0].total
    );

    if (!force && existingClaims >= claimsCount && existingPayments >= paymentsCount) {
      console.log(
        `[seed] Database already populated (claims=${existingClaims}, payments=${existingPayments}). Skipping seed. Use --force to regenerate.`
      );
      return {
        skipped: true,
        claimsCount: existingClaims,
        paymentsCount: existingPayments,
        durationMs: Date.now() - startedAt,
      };
    }

    console.log(
      `[seed] Generating synthetic dataset (claims=${claimsCount}, payments=${paymentsCount}, batchSize=${batchSize}, force=${force})...`
    );

    const rng = createRng(20260101);
    const claims = generateSyntheticClaims(claimsCount, rng);
    const payments = generateSyntheticPayments(paymentsCount, claims, rng);

    await client.query('BEGIN');
    if (force) {
      await client.query('TRUNCATE TABLE payments, claims RESTART IDENTITY CASCADE');
    }

    await insertClaimsInBatches(client, claims, batchSize);
    await insertPaymentsInBatches(client, payments, batchSize);
    await client.query('COMMIT');

    await client.query('ANALYZE claims');
    await client.query('ANALYZE payments');

    const finalClaims = Number(
      (await client.query('SELECT COUNT(*)::BIGINT AS total FROM claims')).rows[0].total
    );
    const finalPayments = Number(
      (await client.query('SELECT COUNT(*)::BIGINT AS total FROM payments')).rows[0].total
    );
    const durationMs = Date.now() - startedAt;

    console.log(
      `[seed] Completed in ${durationMs}ms (claims=${finalClaims}, payments=${finalPayments}).`
    );

    return {
      skipped: false,
      claimsCount: finalClaims,
      paymentsCount: finalPayments,
      durationMs,
    };
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {
      // ignore rollback errors
    }
    throw err;
  } finally {
    client.release();
  }
}

if (require.main === module) {
  runSeed()
    .then(async () => {
      await db.closePool();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('[seed] Failed:', err.message);
      await db.closePool();
      process.exit(1);
    });
}

module.exports = {
  createRng,
  generateSyntheticClaims,
  generateSyntheticPayments,
  runSeed,
};
