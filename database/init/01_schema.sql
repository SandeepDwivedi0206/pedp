-- =============================================================================
-- PEDP Sample Billing Application - Core Database Schema (Sprint 1)
-- 100% synthetic billing domain; zero PII/PHI.
-- =============================================================================

CREATE TABLE IF NOT EXISTS claims (
    id              BIGSERIAL PRIMARY KEY,
    claim_id        VARCHAR(32) NOT NULL UNIQUE,
    account_id      VARCHAR(32) NOT NULL,
    funder_id       VARCHAR(32) NOT NULL,
    provider_id     VARCHAR(32) NOT NULL,
    billing_code    VARCHAR(24) NOT NULL,
    claim_amount    NUMERIC(12, 2) NOT NULL CHECK (claim_amount > 0),
    claim_status    VARCHAR(24) NOT NULL DEFAULT 'SUBMITTED'
                    CHECK (claim_status IN (
                        'SUBMITTED',
                        'IN_REVIEW',
                        'APPROVED',
                        'PARTIALLY_PAID',
                        'PAID',
                        'DENIED',
                        'CANCELLED'
                    )),
    submission_date DATE NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payments (
    id              BIGSERIAL PRIMARY KEY,
    payment_id      VARCHAR(32) NOT NULL UNIQUE,
    claim_id        VARCHAR(32) NOT NULL
                    REFERENCES claims (claim_id) ON DELETE RESTRICT ON UPDATE CASCADE,
    payment_amount  NUMERIC(12, 2) NOT NULL CHECK (payment_amount > 0),
    payment_status  VARCHAR(24) NOT NULL DEFAULT 'COMPLETED'
                    CHECK (payment_status IN (
                        'PENDING',
                        'PROCESSING',
                        'COMPLETED',
                        'FAILED',
                        'REFUNDED'
                    )),
    payment_date    DATE NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Automatically maintain updated_at on claims updates
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_claims_updated_at ON claims;
CREATE TRIGGER trg_claims_updated_at
    BEFORE UPDATE ON claims
    FOR EACH ROW
    EXECUTE FUNCTION set_updated_at();
