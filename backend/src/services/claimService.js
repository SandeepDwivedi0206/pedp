const crypto = require('crypto');
const db = require('../db/pool');
const { NotFoundError } = require('../utils/errors');
const { mapClaimRow, mapPaymentRow } = require('../utils/mappers');

function generateClaimId() {
  const suffix = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `CLM-SYN-${suffix}`;
}

function buildLookupClause(idOrClaimId) {
  const isNumeric = /^\d+$/.test(String(idOrClaimId));
  if (isNumeric) {
    return { clause: 'id = $1', param: Number(idOrClaimId) };
  }
  return { clause: 'claim_id = $1', param: String(idOrClaimId).trim().toUpperCase() };
}

async function listClaims(filters) {
  const conditions = [];
  const params = [];

  if (filters.claimStatus) {
    params.push(filters.claimStatus);
    conditions.push(`claim_status = $${params.length}`);
  }
  if (filters.accountId) {
    params.push(filters.accountId.toUpperCase());
    conditions.push(`account_id = $${params.length}`);
  }
  if (filters.funderId) {
    params.push(filters.funderId.toUpperCase());
    conditions.push(`funder_id = $${params.length}`);
  }
  if (filters.providerId) {
    params.push(filters.providerId.toUpperCase());
    conditions.push(`provider_id = $${params.length}`);
  }
  if (filters.billingCode) {
    params.push(filters.billingCode.toUpperCase());
    conditions.push(`billing_code = $${params.length}`);
  }
  if (filters.minAmount !== undefined) {
    params.push(filters.minAmount);
    conditions.push(`claim_amount >= $${params.length}`);
  }
  if (filters.maxAmount !== undefined) {
    params.push(filters.maxAmount);
    conditions.push(`claim_amount <= $${params.length}`);
  }
  if (filters.fromDate) {
    params.push(filters.fromDate);
    conditions.push(`submission_date >= $${params.length}`);
  }
  if (filters.toDate) {
    params.push(filters.toDate);
    conditions.push(`submission_date <= $${params.length}`);
  }
  if (filters.search) {
    params.push(`%${filters.search}%`);
    const idx = params.length;
    conditions.push(
      `(claim_id ILIKE $${idx} OR account_id ILIKE $${idx} OR funder_id ILIKE $${idx} OR provider_id ILIKE $${idx} OR billing_code ILIKE $${idx})`
    );
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const offset = (filters.page - 1) * filters.limit;

  const countSql = `SELECT COUNT(*)::BIGINT AS total FROM claims ${whereClause}`;
  const dataParams = [...params, filters.limit, offset];
  const dataSql = `
    SELECT id, claim_id, account_id, funder_id, provider_id, billing_code,
           claim_amount, claim_status, submission_date, created_at, updated_at
    FROM claims
    ${whereClause}
    ORDER BY ${filters.sortColumn} ${filters.sortOrder}, id DESC
    LIMIT $${params.length + 1} OFFSET $${params.length + 2}
  `;

  const [countResult, dataResult] = await Promise.all([
    db.query(countSql, params),
    db.query(dataSql, dataParams),
  ]);

  const total = Number(countResult.rows[0]?.total || 0);
  const totalPages = Math.ceil(total / filters.limit);

  return {
    data: dataResult.rows.map(mapClaimRow),
    pagination: {
      page: filters.page,
      limit: filters.limit,
      total,
      totalPages,
      hasNextPage: filters.page < totalPages,
      hasPrevPage: filters.page > 1,
    },
  };
}

async function getClaimById(idOrClaimId) {
  const { clause, param } = buildLookupClause(idOrClaimId);
  const claimResult = await db.query(
    `
      SELECT id, claim_id, account_id, funder_id, provider_id, billing_code,
             claim_amount, claim_status, submission_date, created_at, updated_at
      FROM claims
      WHERE ${clause}
      LIMIT 1
    `,
    [param]
  );

  if (claimResult.rows.length === 0) {
    throw new NotFoundError(`Claim '${idOrClaimId}' not found`);
  }

  const claim = mapClaimRow(claimResult.rows[0]);
  const paymentsResult = await db.query(
    `
      SELECT id, payment_id, claim_id, payment_amount, payment_status, payment_date, created_at
      FROM payments
      WHERE claim_id = $1
      ORDER BY payment_date DESC, id DESC
    `,
    [claim.claimId]
  );

  const payments = paymentsResult.rows.map(mapPaymentRow);
  const totalPaid = Number(
    payments
      .filter((p) => p.paymentStatus === 'COMPLETED')
      .reduce((sum, p) => sum + p.paymentAmount, 0)
      .toFixed(2)
  );

  return {
    ...claim,
    totalPaid,
    remainingBalance: Number(Math.max(0, claim.claimAmount - totalPaid).toFixed(2)),
    payments,
  };
}

async function createClaim(payload) {
  const claimId = payload.claimId || generateClaimId();
  const result = await db.query(
    `
      INSERT INTO claims (
        claim_id, account_id, funder_id, provider_id,
        billing_code, claim_amount, claim_status, submission_date
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING id, claim_id, account_id, funder_id, provider_id, billing_code,
                claim_amount, claim_status, submission_date, created_at, updated_at
    `,
    [
      claimId,
      payload.accountId,
      payload.funderId,
      payload.providerId,
      payload.billingCode,
      payload.claimAmount,
      payload.claimStatus,
      payload.submissionDate,
    ]
  );

  return mapClaimRow(result.rows[0]);
}

async function updateClaim(idOrClaimId, updates) {
  const { clause, param } = buildLookupClause(idOrClaimId);

  const columnMap = {
    accountId: 'account_id',
    funderId: 'funder_id',
    providerId: 'provider_id',
    billingCode: 'billing_code',
    claimAmount: 'claim_amount',
    claimStatus: 'claim_status',
    submissionDate: 'submission_date',
  };

  const setClauses = [];
  const params = [param];

  for (const [key, value] of Object.entries(updates)) {
    const column = columnMap[key];
    if (column) {
      params.push(value);
      setClauses.push(`${column} = $${params.length}`);
    }
  }

  const result = await db.query(
    `
      UPDATE claims
      SET ${setClauses.join(', ')}, updated_at = NOW()
      WHERE ${clause}
      RETURNING id, claim_id, account_id, funder_id, provider_id, billing_code,
                claim_amount, claim_status, submission_date, created_at, updated_at
    `,
    params
  );

  if (result.rows.length === 0) {
    throw new NotFoundError(`Claim '${idOrClaimId}' not found`);
  }

  return mapClaimRow(result.rows[0]);
}

module.exports = {
  listClaims,
  getClaimById,
  createClaim,
  updateClaim,
};
