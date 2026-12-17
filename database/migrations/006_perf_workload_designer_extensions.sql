-- =============================================================================
-- PEDP P4.2 — Journey Versioning Immutability, Dataset Governance & Run Linkage
--
-- Additive, idempotent migration preserving all P1–P4.1 tables and synthetic
-- Billing tables (`claims`, `payments`).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Extend perf_journeys & perf_journey_steps for full P4.2 journey authoring
--    and database-level version immutability
-- -----------------------------------------------------------------------------
ALTER TABLE perf_journeys
    ADD COLUMN IF NOT EXISTS definition_hash VARCHAR(64),
    ADD COLUMN IF NOT EXISTS created_by VARCHAR(128) NOT NULL DEFAULT 'dashboard-admin';

ALTER TABLE perf_journey_steps
    ADD COLUMN IF NOT EXISTS query_params_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS expected_status_codes_json JSONB NOT NULL DEFAULT '[200]'::jsonb,
    ADD COLUMN IF NOT EXISTS timeout_ms INTEGER NOT NULL DEFAULT 15000
        CHECK (timeout_ms >= 100 AND timeout_ms <= 120000);

CREATE OR REPLACE FUNCTION perf_journeys_enforce_immutable()
RETURNS TRIGGER AS $$
BEGIN
    IF (
        OLD.journey_key IS DISTINCT FROM NEW.journey_key OR
        OLD.version_number IS DISTINCT FROM NEW.version_number OR
        OLD.application_id IS DISTINCT FROM NEW.application_id OR
        OLD.environment_id IS DISTINCT FROM NEW.environment_id OR
        OLD.name IS DISTINCT FROM NEW.name OR
        OLD.description IS DISTINCT FROM NEW.description OR
        OLD.weight IS DISTINCT FROM NEW.weight OR
        OLD.metadata_json IS DISTINCT FROM NEW.metadata_json OR
        OLD.definition_hash IS DISTINCT FROM NEW.definition_hash
    ) THEN
        RAISE EXCEPTION 'perf_journeys specification columns are immutable; create a new version instead';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_perf_journeys_immutable ON perf_journeys;
CREATE TRIGGER trg_perf_journeys_immutable
    BEFORE UPDATE ON perf_journeys
    FOR EACH ROW
    EXECUTE FUNCTION perf_journeys_enforce_immutable();

CREATE OR REPLACE FUNCTION perf_journey_steps_enforce_immutable()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'perf_journey_steps rows are immutable; create a new journey version instead';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_perf_journey_steps_immutable ON perf_journey_steps;
CREATE TRIGGER trg_perf_journey_steps_immutable
    BEFORE UPDATE ON perf_journey_steps
    FOR EACH ROW
    EXECUTE FUNCTION perf_journey_steps_enforce_immutable();

-- -----------------------------------------------------------------------------
-- 2. Extend perf_datasets for explicit allocation, exhaustion & upload metadata
-- -----------------------------------------------------------------------------
ALTER TABLE perf_datasets
    ADD COLUMN IF NOT EXISTS allocation_mode VARCHAR(24) NOT NULL DEFAULT 'sequential'
        CHECK (allocation_mode IN ('sequential', 'random', 'per_vu')),
    ADD COLUMN IF NOT EXISTS exhaustion_policy VARCHAR(24) NOT NULL DEFAULT 'stop_thread'
        CHECK (exhaustion_policy IN ('recycle', 'stop_thread', 'stop_test')),
    ADD COLUMN IF NOT EXISTS file_size_bytes BIGINT NOT NULL DEFAULT 0
        CHECK (file_size_bytes >= 0),
    ADD COLUMN IF NOT EXISTS encoding VARCHAR(32) NOT NULL DEFAULT 'utf-8',
    ADD COLUMN IF NOT EXISTS created_by VARCHAR(128) NOT NULL DEFAULT 'dashboard-admin';

-- -----------------------------------------------------------------------------
-- 3. Link perf_runs to immutable journey and dataset versions (ON DELETE RESTRICT)
-- -----------------------------------------------------------------------------
ALTER TABLE perf_runs
    ADD COLUMN IF NOT EXISTS journey_id BIGINT
        REFERENCES perf_journeys (id) ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD COLUMN IF NOT EXISTS journey_key VARCHAR(64),
    ADD COLUMN IF NOT EXISTS journey_version INTEGER,
    ADD COLUMN IF NOT EXISTS dataset_id BIGINT
        REFERENCES perf_datasets (id) ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD COLUMN IF NOT EXISTS dataset_key VARCHAR(64),
    ADD COLUMN IF NOT EXISTS dataset_version INTEGER,
    ADD COLUMN IF NOT EXISTS dataset_checksum_sha256 VARCHAR(64);

CREATE INDEX IF NOT EXISTS idx_perf_runs_journey_id
    ON perf_runs (journey_id)
    WHERE journey_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_perf_runs_dataset_id
    ON perf_runs (dataset_id)
    WHERE dataset_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_perf_journeys_key_version_desc
    ON perf_journeys (journey_key, version_number DESC);
