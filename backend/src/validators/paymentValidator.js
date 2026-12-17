const { ValidationError } = require('../utils/errors');
const { isValidIsoDate } = require('./claimValidator');

const ALLOWED_PAYMENT_STATUSES = [
  'PENDING',
  'PROCESSING',
  'COMPLETED',
  'FAILED',
  'REFUNDED',
];

const PAYMENT_SORT_MAP = {
  id: 'id',
  paymentId: 'payment_id',
  claimId: 'claim_id',
  paymentAmount: 'payment_amount',
  paymentStatus: 'payment_status',
  paymentDate: 'payment_date',
  createdAt: 'created_at',
};

const ID_REGEX = /^[A-Z0-9][A-Z0-9_-]{1,31}$/i;

function validateListPaymentsQuery(query) {
  const errors = [];

  const page = query.page !== undefined ? Number.parseInt(query.page, 10) : 1;
  const limit = query.limit !== undefined ? Number.parseInt(query.limit, 10) : 20;

  if (!Number.isInteger(page) || page < 1) {
    errors.push('page must be a positive integer');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    errors.push('limit must be an integer between 1 and 100');
  }

  let paymentStatus;
  if (query.paymentStatus !== undefined && query.paymentStatus !== '') {
    paymentStatus = String(query.paymentStatus).toUpperCase();
    if (!ALLOWED_PAYMENT_STATUSES.includes(paymentStatus)) {
      errors.push(`paymentStatus must be one of: ${ALLOWED_PAYMENT_STATUSES.join(', ')}`);
    }
  }

  let minAmount;
  if (query.minAmount !== undefined && query.minAmount !== '') {
    minAmount = Number(query.minAmount);
    if (!Number.isFinite(minAmount) || minAmount < 0) {
      errors.push('minAmount must be a non-negative number');
    }
  }

  let maxAmount;
  if (query.maxAmount !== undefined && query.maxAmount !== '') {
    maxAmount = Number(query.maxAmount);
    if (!Number.isFinite(maxAmount) || maxAmount < 0) {
      errors.push('maxAmount must be a non-negative number');
    }
  }

  if (minAmount !== undefined && maxAmount !== undefined && minAmount > maxAmount) {
    errors.push('minAmount cannot be greater than maxAmount');
  }

  if (query.fromDate !== undefined && query.fromDate !== '' && !isValidIsoDate(query.fromDate)) {
    errors.push('fromDate must be a valid YYYY-MM-DD date');
  }
  if (query.toDate !== undefined && query.toDate !== '' && !isValidIsoDate(query.toDate)) {
    errors.push('toDate must be a valid YYYY-MM-DD date');
  }

  const sortBy = query.sortBy || 'paymentDate';
  if (!PAYMENT_SORT_MAP[sortBy]) {
    errors.push(`sortBy must be one of: ${Object.keys(PAYMENT_SORT_MAP).join(', ')}`);
  }

  const sortOrder = String(query.sortOrder || 'desc').toUpperCase();
  if (sortOrder !== 'ASC' && sortOrder !== 'DESC') {
    errors.push('sortOrder must be asc or desc');
  }

  if (errors.length > 0) {
    throw new ValidationError('Invalid payments query parameters', errors);
  }

  return {
    page,
    limit,
    claimId: query.claimId ? String(query.claimId).trim().toUpperCase() : undefined,
    paymentStatus,
    minAmount,
    maxAmount,
    fromDate: query.fromDate || undefined,
    toDate: query.toDate || undefined,
    sortColumn: PAYMENT_SORT_MAP[sortBy],
    sortOrder,
  };
}

function validateCreatePaymentBody(body) {
  const errors = [];
  if (!body || typeof body !== 'object') {
    throw new ValidationError('Request body must be a JSON object');
  }

  if (body.paymentId !== undefined && body.paymentId !== '') {
    if (typeof body.paymentId !== 'string' || !ID_REGEX.test(body.paymentId.trim())) {
      errors.push('paymentId must be 2-32 alphanumeric characters (hyphens/underscores allowed)');
    }
  }

  if (!body.claimId || typeof body.claimId !== 'string' || !ID_REGEX.test(body.claimId.trim())) {
    errors.push('claimId is required and must be 2-32 alphanumeric characters');
  }

  const amount = Number(body.paymentAmount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) {
    errors.push('paymentAmount must be a positive number between 0.01 and 10,000,000');
  }

  let paymentStatus = 'COMPLETED';
  if (body.paymentStatus !== undefined && body.paymentStatus !== '') {
    paymentStatus = String(body.paymentStatus).toUpperCase();
    if (!ALLOWED_PAYMENT_STATUSES.includes(paymentStatus)) {
      errors.push(`paymentStatus must be one of: ${ALLOWED_PAYMENT_STATUSES.join(', ')}`);
    }
  }

  const paymentDate = body.paymentDate || new Date().toISOString().slice(0, 10);
  if (!isValidIsoDate(paymentDate)) {
    errors.push('paymentDate must be a valid YYYY-MM-DD date');
  }

  if (errors.length > 0) {
    throw new ValidationError('Invalid payment payload', errors);
  }

  return {
    paymentId: body.paymentId ? body.paymentId.trim().toUpperCase() : undefined,
    claimId: body.claimId.trim().toUpperCase(),
    paymentAmount: Number(amount.toFixed(2)),
    paymentStatus,
    paymentDate,
  };
}

function validateFinancialReportQuery(query) {
  const errors = [];
  if (query.fromDate !== undefined && query.fromDate !== '' && !isValidIsoDate(query.fromDate)) {
    errors.push('fromDate must be a valid YYYY-MM-DD date');
  }
  if (query.toDate !== undefined && query.toDate !== '' && !isValidIsoDate(query.toDate)) {
    errors.push('toDate must be a valid YYYY-MM-DD date');
  }
  if (query.fromDate && query.toDate && query.fromDate > query.toDate) {
    errors.push('fromDate cannot be after toDate');
  }

  if (errors.length > 0) {
    throw new ValidationError('Invalid financial report query parameters', errors);
  }

  return {
    fromDate: query.fromDate || undefined,
    toDate: query.toDate || undefined,
    funderId: query.funderId ? String(query.funderId).trim().toUpperCase() : undefined,
  };
}

module.exports = {
  ALLOWED_PAYMENT_STATUSES,
  PAYMENT_SORT_MAP,
  validateListPaymentsQuery,
  validateCreatePaymentBody,
  validateFinancialReportQuery,
};
