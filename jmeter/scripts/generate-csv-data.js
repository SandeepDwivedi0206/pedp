#!/usr/bin/env node
/**
 * PEDP Synthetic CSV Dataset Generator for Apache JMeter
 *
 * Generates deterministic, 100% synthetic CSV datasets aligned with the
 * PostgreSQL seed dataset (backend/src/db/seed.js). Zero real patient,
 * client, or production data is ever generated.
 *
 * Outputs (in jmeter/data/):
 *   - claims-lookup.csv    : Existing seeded claim IDs & filter dimensions
 *   - billing-payloads.csv : Synthetic payloads for POST /api/claims & POST /api/payments
 *   - report-filters.csv   : Synthetic date range & funder filters for GET /api/reports/financial
 */

const fs = require('fs');
const path = require('path');

function createRng(seed = 20260202) {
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
  const d = new Date(baseDate.getTime());
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

const DATA_DIR = path.resolve(__dirname, '..', 'data');
const ACCOUNTS = Array.from({ length: 500 }, (_, i) => `ACC-SYN-${pad(i + 1, 4)}`);
const FUNDERS = Array.from({ length: 20 }, (_, i) => `FND-SYN-${pad(i + 1, 2)}`);
const PROVIDERS = Array.from({ length: 100 }, (_, i) => `PRV-SYN-${pad(i + 1, 3)}`);
const BILLING_CODES = Array.from({ length: 50 }, (_, i) => `BILL-${1001 + i}`);
const CLAIM_STATUSES = ['SUBMITTED', 'IN_REVIEW', 'APPROVED', 'PARTIALLY_PAID', 'PAID'];
const PAYMENT_STATUSES = ['COMPLETED', 'PENDING', 'PROCESSING'];
const SORT_FIELDS = ['submissionDate', 'claimAmount', 'createdAt', 'claimId'];

function generateClaimsLookupCsv(rng, count = 500) {
  const header = 'claimId,accountId,funderId,providerId,billingCode,claimStatus,page,limit,sortBy';
  const rows = [header];

  // Deterministic spread across seeded CLM-SYN-000001 .. CLM-SYN-010000
  const step = Math.max(1, Math.floor(10000 / count));
  for (let i = 0; i < count; i += 1) {
    const claimNum = Math.min(10000, i * step + 1 + Math.floor(rng() * Math.min(step, 5)));
    const claimId = `CLM-SYN-${pad(claimNum, 6)}`;
    const accountId = ACCOUNTS[Math.floor(rng() * ACCOUNTS.length)];
    const funderId = FUNDERS[Math.floor(rng() * FUNDERS.length)];
    const providerId = PROVIDERS[Math.floor(rng() * PROVIDERS.length)];
    const billingCode = BILLING_CODES[Math.floor(rng() * BILLING_CODES.length)];
    const claimStatus = CLAIM_STATUSES[Math.floor(rng() * CLAIM_STATUSES.length)];
    const page = 1 + Math.floor(rng() * 5);
    const limit = [10, 20, 25, 50][Math.floor(rng() * 4)];
    const sortBy = SORT_FIELDS[Math.floor(rng() * SORT_FIELDS.length)];

    rows.push(
      [claimId, accountId, funderId, providerId, billingCode, claimStatus, page, limit, sortBy].join(',')
    );
  }

  return `${rows.join('\n')}\n`;
}

function generateBillingPayloadsCsv(rng, count = 250) {
  const header =
    'accountId,funderId,providerId,billingCode,claimAmount,updatedClaimStatus,paymentAmount,paymentStatus,submissionDate,paymentDate';
  const rows = [header];
  const baseDate = new Date('2025-12-01T00:00:00.000Z');

  for (let i = 0; i < count; i += 1) {
    const accountId = ACCOUNTS[Math.floor(rng() * ACCOUNTS.length)];
    const funderId = FUNDERS[Math.floor(rng() * FUNDERS.length)];
    const providerId = PROVIDERS[Math.floor(rng() * PROVIDERS.length)];
    const billingCode = BILLING_CODES[Math.floor(rng() * BILLING_CODES.length)];
    const claimAmount = Number((125 + rng() * 4875).toFixed(2));
    const updatedClaimStatus = ['IN_REVIEW', 'APPROVED'][Math.floor(rng() * 2)];
    const paymentRatio = 0.35 + rng() * 0.65;
    const paymentAmount = Number(Math.max(25, claimAmount * paymentRatio).toFixed(2));
    const paymentStatus = PAYMENT_STATUSES[Math.floor(rng() * PAYMENT_STATUSES.length)];
    const subDate = addDays(baseDate, -Math.floor(rng() * 90));
    const payDate = addDays(subDate, 1 + Math.floor(rng() * 14));

    rows.push(
      [
        accountId,
        funderId,
        providerId,
        billingCode,
        claimAmount.toFixed(2),
        updatedClaimStatus,
        paymentAmount.toFixed(2),
        paymentStatus,
        formatIsoDate(subDate),
        formatIsoDate(payDate),
      ].join(',')
    );
  }

  return `${rows.join('\n')}\n`;
}

function generateReportFiltersCsv(rng, count = 60) {
  const header = 'fromDate,toDate,funderId';
  const rows = [header];
  const anchor = new Date('2025-12-15T00:00:00.000Z');

  for (let i = 0; i < count; i += 1) {
    const spanDays = [30, 60, 90, 180, 365][i % 5];
    const endOffset = Math.floor(rng() * 30);
    const toDate = addDays(anchor, -endOffset);
    const fromDate = addDays(toDate, -spanDays);
    // Mix unfiltered (all funders) and single-funder queries
    const funderId = i % 3 === 0 ? '' : FUNDERS[Math.floor(rng() * FUNDERS.length)];

    rows.push([formatIsoDate(fromDate), formatIsoDate(toDate), funderId].join(','));
  }

  return `${rows.join('\n')}\n`;
}

function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const rng = createRng(20260202);

  const files = [
    { name: 'claims-lookup.csv', content: generateClaimsLookupCsv(rng, 500) },
    { name: 'billing-payloads.csv', content: generateBillingPayloadsCsv(rng, 250) },
    { name: 'report-filters.csv', content: generateReportFiltersCsv(rng, 60) },
  ];

  for (const file of files) {
    const outPath = path.join(DATA_DIR, file.name);
    fs.writeFileSync(outPath, file.content, 'utf8');
    const lineCount = file.content.trim().split('\n').length - 1;
    console.log(`[csv-gen] Wrote ${outPath} (${lineCount} synthetic rows)`);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  generateClaimsLookupCsv,
  generateBillingPayloadsCsv,
  generateReportFiltersCsv,
};
