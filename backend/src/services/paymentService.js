const crypto = require('crypto');
const db = require('../db/pool');
const { NotFoundError, ValidationError } = require('../utils/errors');
const { mapPaymentRow } = require('../utils/mappers');

function generatePaymentId() {
  const suffix = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `PAY-SYN-${suffix}`;
}

async function listPayments(filters) {
  const conditions = [];
  const params = [];

  if (filters.claimId) {
    params.push(filters.claimId);
    conditions.push(`claim_id = $${params.length}`);
  }
  if (filters.paymentStatus) {
    params.push(filters.paymentStatus);
    conditions.push(`payment_status = $${params.length}`);
  }
  if (filters.minAmount !== undefined) {
    params.push(filters.minAmount);
    conditions.push(`payment_amount >= $${params.length}`);
  }
  if (filters.maxAmount !== undefined) {
    params.push(filters.maxAmount);
    conditions.push(`payment_amount <= $${params.length}`);
  }
  if (filters.fromDate) {
    params.push(filters.fromDate);
    conditions.push(`payment_date >= $${params.length}`);
  }
  if (filters.toDate) {
    params.push(filters.toDate);
    conditions.push(`payment_date <= $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const offset = (filters.page - 1) * filters.limit;

  const countSql = `SELECT COUNT(*)::BIGINT AS total FROM payments ${whereClause}`;
  const dataParams = [...params, filters.limit, offset];
  const dataSql = `
    SELECT id, payment_id, claim_id, payment_amount, payment_status, payment_date, created_at
    FROM payments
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
    data: dataResult.rows.map(mapPaymentRow),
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

async function createPayment(payload) {
  const paymentId = payload.paymentId || generatePaymentId();

  return db.withTransaction(async (client) => {
    const claimResult = await client.query(
      `
        SELECT id, claim_id, claim_amount, claim_status
        FROM claims
        WHERE claim_id = $1
        FOR UPDATE
      `,
      [payload.claimId]
    );

    if (claimResult.rows.length === 0) {
      throw new NotFoundError(`Claim '${payload.claimId}' not found`);
    }

    const claim = claimResult.rows[0];
    if (claim.claim_status === 'CANCELLED' || claim.claim_status === 'DENIED') {
      throw new ValidationError(
        `Cannot record payment for claim '${claim.claim_id}' with status '${claim.claim_status}'`
      );
    }

    const paymentResult = await client.query(
      `
        INSERT INTO payments (payment_id, claim_id, payment_amount, payment_status, payment_date)
        VALUES ($1, $2, $3, $4, $5)
        RETURNING id, payment_id, claim_id, payment_amount, payment_status, payment_date, created_at
      `,
      [
        paymentId,
        payload.claimId,
        payload.paymentAmount,
        payload.paymentStatus,
        payload.paymentDate,
      ]
    );

    const paidSummary = await client.query(
      `
        SELECT COALESCE(SUM(payment_amount), 0)::NUMERIC(14, 2) AS total_paid
        FROM payments
        WHERE claim_id = $1 AND payment_status = 'COMPLETED'
      `,
      [payload.claimId]
    );

    const totalPaid = Number(paidSummary.rows[0].total_paid || 0);
    const claimAmount = Number(claim.claim_amount);
    let updatedClaimStatus = claim.claim_status;

    if (payload.paymentStatus === 'COMPLETED') {
      if (totalPaid >= claimAmount) {
        updatedClaimStatus = 'PAID';
      } else if (totalPaid > 0) {
        updatedClaimStatus = 'PARTIALLY_PAID';
      }

      if (updatedClaimStatus !== claim.claim_status) {
        await client.query(
          `UPDATE claims SET claim_status = $1, updated_at = NOW() WHERE claim_id = $2`,
          [updatedClaimStatus, payload.claimId]
        );
      }
    }

    return {
      payment: mapPaymentRow(paymentResult.rows[0]),
      claimSummary: {
        claimId: claim.claim_id,
        claimAmount,
        totalPaid: Number(totalPaid.toFixed(2)),
        remainingBalance: Number(Math.max(0, claimAmount - totalPaid).toFixed(2)),
        claimStatus: updatedClaimStatus,
      },
    };
  });
}

module.exports = {
  listPayments,
  createPayment,
};
