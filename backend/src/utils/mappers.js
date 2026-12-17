function formatDateOnly(value) {
  if (!value) return null;
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  return String(value).slice(0, 10);
}

function formatTimestamp(value) {
  if (!value) return null;
  if (value instanceof Date) {
    return value.toISOString();
  }
  return new Date(value).toISOString();
}

function mapClaimRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    claimId: row.claim_id,
    accountId: row.account_id,
    funderId: row.funder_id,
    providerId: row.provider_id,
    billingCode: row.billing_code,
    claimAmount: Number(row.claim_amount),
    claimStatus: row.claim_status,
    submissionDate: formatDateOnly(row.submission_date),
    createdAt: formatTimestamp(row.created_at),
    updatedAt: formatTimestamp(row.updated_at),
  };
}

function mapPaymentRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    paymentId: row.payment_id,
    claimId: row.claim_id,
    paymentAmount: Number(row.payment_amount),
    paymentStatus: row.payment_status,
    paymentDate: formatDateOnly(row.payment_date),
    createdAt: formatTimestamp(row.created_at),
  };
}

module.exports = {
  formatDateOnly,
  formatTimestamp,
  mapClaimRow,
  mapPaymentRow,
};
