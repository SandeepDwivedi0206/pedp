const { ValidationError } = require('../utils/errors');

const ALLOWED_CLAIM_STATUSES = [
  'SUBMITTED',
  'IN_REVIEW',
  'APPROVED',
  'PARTIALLY_PAID',
  'PAID',
  'DENIED',
  'CANCELLED',
];

const CLAIM_SORT_MAP = {
  id: 'id',
  claimId: 'claim_id',
  accountId: 'account_id',
  funderId: 'funder_id',
  providerId: 'provider_id',
  billingCode: 'billing_code',
  claimAmount: 'claim_amount',
  claimStatus: 'claim_status',
  submissionDate: 'submission_date',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
};

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const ID_REGEX = /^[A-Z0-9][A-Z0-9_-]{1,31}$/i;
const BILLING_CODE_REGEX = /^[A-Z0-9][A-Z0-9_-]{2,23}$/i;

function isValidIsoDate(value) {
  if (typeof value !== 'string' || !DATE_REGEX.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function parsePositiveNumber(value, fieldName, errors) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0 || num > 10000000) {
    errors.push(`${fieldName} must be a positive number between 0.01 and 10,000,000`);
    return null;
  }
  return Number(num.toFixed(2));
}

function validateListClaimsQuery(query) {
  const errors = [];

  const page = query.page !== undefined ? Number.parseInt(query.page, 10) : 1;
  const limit = query.limit !== undefined ? Number.parseInt(query.limit, 10) : 20;

  if (!Number.isInteger(page) || page < 1) {
    errors.push('page must be a positive integer');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    errors.push('limit must be an integer between 1 and 100');
  }

  let claimStatus;
  if (query.claimStatus !== undefined && query.claimStatus !== '') {
    claimStatus = String(query.claimStatus).toUpperCase();
    if (!ALLOWED_CLAIM_STATUSES.includes(claimStatus)) {
      errors.push(`claimStatus must be one of: ${ALLOWED_CLAIM_STATUSES.join(', ')}`);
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

  const sortBy = query.sortBy || 'submissionDate';
  if (!CLAIM_SORT_MAP[sortBy]) {
    errors.push(`sortBy must be one of: ${Object.keys(CLAIM_SORT_MAP).join(', ')}`);
  }

  const sortOrder = String(query.sortOrder || 'desc').toUpperCase();
  if (sortOrder !== 'ASC' && sortOrder !== 'DESC') {
    errors.push('sortOrder must be asc or desc');
  }

  if (errors.length > 0) {
    throw new ValidationError('Invalid claims query parameters', errors);
  }

  return {
    page,
    limit,
    claimStatus,
    accountId: query.accountId ? String(query.accountId).trim() : undefined,
    funderId: query.funderId ? String(query.funderId).trim() : undefined,
    providerId: query.providerId ? String(query.providerId).trim() : undefined,
    billingCode: query.billingCode ? String(query.billingCode).trim() : undefined,
    minAmount,
    maxAmount,
    fromDate: query.fromDate || undefined,
    toDate: query.toDate || undefined,
    search: query.search ? String(query.search).trim() : undefined,
    sortColumn: CLAIM_SORT_MAP[sortBy],
    sortOrder,
  };
}

function validateCreateClaimBody(body) {
  const errors = [];
  if (!body || typeof body !== 'object') {
    throw new ValidationError('Request body must be a JSON object');
  }

  if (body.claimId !== undefined && body.claimId !== '') {
    if (typeof body.claimId !== 'string' || !ID_REGEX.test(body.claimId.trim())) {
      errors.push('claimId must be 2-32 alphanumeric characters (hyphens/underscores allowed)');
    }
  }

  for (const field of ['accountId', 'funderId', 'providerId']) {
    if (!body[field] || typeof body[field] !== 'string' || !ID_REGEX.test(body[field].trim())) {
      errors.push(`${field} is required and must be 2-32 alphanumeric characters`);
    }
  }

  if (
    !body.billingCode ||
    typeof body.billingCode !== 'string' ||
    !BILLING_CODE_REGEX.test(body.billingCode.trim())
  ) {
    errors.push('billingCode is required and must be 3-24 alphanumeric characters');
  }

  const claimAmount = parsePositiveNumber(body.claimAmount, 'claimAmount', errors);

  let claimStatus = 'SUBMITTED';
  if (body.claimStatus !== undefined && body.claimStatus !== '') {
    claimStatus = String(body.claimStatus).toUpperCase();
    if (!ALLOWED_CLAIM_STATUSES.includes(claimStatus)) {
      errors.push(`claimStatus must be one of: ${ALLOWED_CLAIM_STATUSES.join(', ')}`);
    }
  }

  const submissionDate = body.submissionDate || new Date().toISOString().slice(0, 10);
  if (!isValidIsoDate(submissionDate)) {
    errors.push('submissionDate must be a valid YYYY-MM-DD date');
  }

  if (errors.length > 0) {
    throw new ValidationError('Invalid claim payload', errors);
  }

  return {
    claimId: body.claimId ? body.claimId.trim().toUpperCase() : undefined,
    accountId: body.accountId.trim().toUpperCase(),
    funderId: body.funderId.trim().toUpperCase(),
    providerId: body.providerId.trim().toUpperCase(),
    billingCode: body.billingCode.trim().toUpperCase(),
    claimAmount,
    claimStatus,
    submissionDate,
  };
}

function validateUpdateClaimBody(body) {
  const errors = [];
  if (!body || typeof body !== 'object') {
    throw new ValidationError('Request body must be a JSON object');
  }

  const updates = {};

  for (const field of ['accountId', 'funderId', 'providerId']) {
    if (body[field] !== undefined) {
      if (typeof body[field] !== 'string' || !ID_REGEX.test(body[field].trim())) {
        errors.push(`${field} must be 2-32 alphanumeric characters`);
      } else {
        updates[field] = body[field].trim().toUpperCase();
      }
    }
  }

  if (body.billingCode !== undefined) {
    if (typeof body.billingCode !== 'string' || !BILLING_CODE_REGEX.test(body.billingCode.trim())) {
      errors.push('billingCode must be 3-24 alphanumeric characters');
    } else {
      updates.billingCode = body.billingCode.trim().toUpperCase();
    }
  }

  if (body.claimAmount !== undefined) {
    const parsed = parsePositiveNumber(body.claimAmount, 'claimAmount', errors);
    if (parsed !== null) {
      updates.claimAmount = parsed;
    }
  }

  if (body.claimStatus !== undefined) {
    const normalized = String(body.claimStatus).toUpperCase();
    if (!ALLOWED_CLAIM_STATUSES.includes(normalized)) {
      errors.push(`claimStatus must be one of: ${ALLOWED_CLAIM_STATUSES.join(', ')}`);
    } else {
      updates.claimStatus = normalized;
    }
  }

  if (body.submissionDate !== undefined) {
    if (!isValidIsoDate(body.submissionDate)) {
      errors.push('submissionDate must be a valid YYYY-MM-DD date');
    } else {
      updates.submissionDate = body.submissionDate;
    }
  }

  if (errors.length > 0) {
    throw new ValidationError('Invalid claim update payload', errors);
  }

  if (Object.keys(updates).length === 0) {
    throw new ValidationError('At least one updatable field must be provided');
  }

  return updates;
}

module.exports = {
  ALLOWED_CLAIM_STATUSES,
  CLAIM_SORT_MAP,
  isValidIsoDate,
  validateListClaimsQuery,
  validateCreateClaimBody,
  validateUpdateClaimBody,
};
