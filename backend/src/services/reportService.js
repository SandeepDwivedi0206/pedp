const db = require('../db/pool');

async function getFinancialReport(filters = {}) {
  const claimConditions = [];
  const claimParams = [];

  if (filters.fromDate) {
    claimParams.push(filters.fromDate);
    claimConditions.push(`c.submission_date >= $${claimParams.length}`);
  }
  if (filters.toDate) {
    claimParams.push(filters.toDate);
    claimConditions.push(`c.submission_date <= $${claimParams.length}`);
  }
  if (filters.funderId) {
    claimParams.push(filters.funderId);
    claimConditions.push(`c.funder_id = $${claimParams.length}`);
  }

  const claimWhere = claimConditions.length > 0 ? `WHERE ${claimConditions.join(' AND ')}` : '';

  const [
    overallClaimsResult,
    overallPaymentsResult,
    statusBreakdownResult,
    paymentStatusResult,
    topFundersResult,
    topBillingCodesResult,
  ] = await Promise.all([
    db.query(
      `
        SELECT
          COUNT(*)::BIGINT AS total_claims,
          COALESCE(SUM(c.claim_amount), 0)::NUMERIC(14, 2) AS total_claim_amount,
          COALESCE(AVG(c.claim_amount), 0)::NUMERIC(14, 2) AS average_claim_amount
        FROM claims c
        ${claimWhere}
      `,
      claimParams
    ),
    db.query(
      `
        SELECT
          COUNT(p.id)::BIGINT AS total_payments,
          COALESCE(SUM(CASE WHEN p.payment_status = 'COMPLETED' THEN p.payment_amount ELSE 0 END), 0)::NUMERIC(14, 2) AS total_paid_amount,
          COALESCE(SUM(CASE WHEN p.payment_status IN ('PENDING', 'PROCESSING') THEN p.payment_amount ELSE 0 END), 0)::NUMERIC(14, 2) AS in_flight_payment_amount
        FROM payments p
        INNER JOIN claims c ON c.claim_id = p.claim_id
        ${claimWhere}
      `,
      claimParams
    ),
    db.query(
      `
        SELECT
          c.claim_status,
          COUNT(*)::BIGINT AS claim_count,
          COALESCE(SUM(c.claim_amount), 0)::NUMERIC(14, 2) AS total_amount
        FROM claims c
        ${claimWhere}
        GROUP BY c.claim_status
        ORDER BY total_amount DESC
      `,
      claimParams
    ),
    db.query(
      `
        SELECT
          p.payment_status,
          COUNT(*)::BIGINT AS payment_count,
          COALESCE(SUM(p.payment_amount), 0)::NUMERIC(14, 2) AS total_amount
        FROM payments p
        INNER JOIN claims c ON c.claim_id = p.claim_id
        ${claimWhere}
        GROUP BY p.payment_status
        ORDER BY total_amount DESC
      `,
      claimParams
    ),
    db.query(
      `
        SELECT
          c.funder_id,
          COUNT(*)::BIGINT AS claim_count,
          COALESCE(SUM(c.claim_amount), 0)::NUMERIC(14, 2) AS total_billed
        FROM claims c
        ${claimWhere}
        GROUP BY c.funder_id
        ORDER BY total_billed DESC
        LIMIT 10
      `,
      claimParams
    ),
    db.query(
      `
        SELECT
          c.billing_code,
          COUNT(*)::BIGINT AS claim_count,
          COALESCE(SUM(c.claim_amount), 0)::NUMERIC(14, 2) AS total_billed,
          COALESCE(AVG(c.claim_amount), 0)::NUMERIC(14, 2) AS avg_amount
        FROM claims c
        ${claimWhere}
        GROUP BY c.billing_code
        ORDER BY total_billed DESC
        LIMIT 10
      `,
      claimParams
    ),
  ]);

  const claimTotals = overallClaimsResult.rows[0] || {};
  const paymentTotals = overallPaymentsResult.rows[0] || {};

  const totalClaims = Number(claimTotals.total_claims || 0);
  const totalClaimAmount = Number(claimTotals.total_claim_amount || 0);
  const averageClaimAmount = Number(claimTotals.average_claim_amount || 0);
  const totalPayments = Number(paymentTotals.total_payments || 0);
  const totalPaidAmount = Number(paymentTotals.total_paid_amount || 0);
  const inFlightPaymentAmount = Number(paymentTotals.in_flight_payment_amount || 0);
  const outstandingAmount = Number(Math.max(0, totalClaimAmount - totalPaidAmount).toFixed(2));
  const collectionRatePercent =
    totalClaimAmount > 0 ? Number(((totalPaidAmount / totalClaimAmount) * 100).toFixed(2)) : 0;

  return {
    generatedAt: new Date().toISOString(),
    filters: {
      fromDate: filters.fromDate || null,
      toDate: filters.toDate || null,
      funderId: filters.funderId || null,
    },
    summary: {
      totalClaims,
      totalClaimAmount,
      averageClaimAmount,
      totalPayments,
      totalPaidAmount,
      inFlightPaymentAmount,
      outstandingAmount,
      collectionRatePercent,
    },
    claimsByStatus: statusBreakdownResult.rows.map((row) => ({
      claimStatus: row.claim_status,
      claimCount: Number(row.claim_count),
      totalAmount: Number(row.total_amount),
    })),
    paymentsByStatus: paymentStatusResult.rows.map((row) => ({
      paymentStatus: row.payment_status,
      paymentCount: Number(row.payment_count),
      totalAmount: Number(row.total_amount),
    })),
    topFunders: topFundersResult.rows.map((row) => ({
      funderId: row.funder_id,
      claimCount: Number(row.claim_count),
      totalBilled: Number(row.total_billed),
    })),
    topBillingCodes: topBillingCodesResult.rows.map((row) => ({
      billingCode: row.billing_code,
      claimCount: Number(row.claim_count),
      totalBilled: Number(row.total_billed),
      averageAmount: Number(row.avg_amount),
    })),
  };
}

module.exports = {
  getFinancialReport,
};
