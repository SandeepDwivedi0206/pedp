-- =============================================================================
-- PEDP Sample Billing Application - Performance Indexes (Sprint 1)
-- Supports pagination, filtering, joins, and financial report aggregations.
-- Note: In Sprint 5, specific indexes can be dropped/recreated to demonstrate
-- query latency optimization before & after indexing.
-- =============================================================================

-- Claims filtering & sorting indexes
CREATE INDEX IF NOT EXISTS idx_claims_status
    ON claims (claim_status);

CREATE INDEX IF NOT EXISTS idx_claims_account_id
    ON claims (account_id);

CREATE INDEX IF NOT EXISTS idx_claims_funder_id
    ON claims (funder_id);

CREATE INDEX IF NOT EXISTS idx_claims_provider_id
    ON claims (provider_id);

CREATE INDEX IF NOT EXISTS idx_claims_billing_code
    ON claims (billing_code);

CREATE INDEX IF NOT EXISTS idx_claims_submission_date
    ON claims (submission_date DESC);

CREATE INDEX IF NOT EXISTS idx_claims_created_at
    ON claims (created_at DESC);

-- Composite indexes for common billing queries & financial reports
CREATE INDEX IF NOT EXISTS idx_claims_status_submission_date
    ON claims (claim_status, submission_date DESC);

CREATE INDEX IF NOT EXISTS idx_claims_funder_submission_date
    ON claims (funder_id, submission_date DESC);

-- Payments join & filtering indexes
CREATE INDEX IF NOT EXISTS idx_payments_claim_id
    ON payments (claim_id);

CREATE INDEX IF NOT EXISTS idx_payments_status
    ON payments (payment_status);

CREATE INDEX IF NOT EXISTS idx_payments_date
    ON payments (payment_date DESC);

CREATE INDEX IF NOT EXISTS idx_payments_claim_status
    ON payments (claim_id, payment_status);
