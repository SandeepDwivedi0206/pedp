-- =============================================================================
-- PEDP P4.1 Migration 004: Engine-Independent Workload Domain Schema
-- Tables:
--   - perf_workload_definitions (immutable versioned rows per workload_key)
--   - perf_workload_stages      (immutable sequential load stages per version)
--   - perf_journeys             (versioned engine-independent user journeys)
--   - perf_journey_steps        (ordered safe journey steps; no shell/scripts)
--   - perf_datasets             (versioned test data references)
-- Additive links on perf_environments (workload_policy_json) & perf_runs
-- (workload_definition_id ON DELETE RESTRICT + execution_contract_json).
-- Synthetic Billing tables (claims, payments) are NOT modified.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Environment-Level Workload Safety Policy Extension (Additive)
-- -----------------------------------------------------------------------------
ALTER TABLE perf_environments
    ADD COLUMN IF NOT EXISTS workload_policy_json JSONB NOT NULL DEFAULT '{}'::jsonb;

-- -----------------------------------------------------------------------------
-- 2. Immutable Versioned Workload Definitions
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS perf_workload_definitions (
    id                   BIGSERIAL PRIMARY KEY,
    workload_key         VARCHAR(64) NOT NULL,
    version_number       INTEGER NOT NULL CHECK (version_number >= 1),
    is_latest            BOOLEAN NOT NULL DEFAULT TRUE,
    application_id       VARCHAR(64) NOT NULL
                         REFERENCES perf_applications (id) ON DELETE RESTRICT ON UPDATE CASCADE,
    environment_id       VARCHAR(64)
                         REFERENCES perf_environments (id) ON DELETE RESTRICT ON UPDATE CASCADE,
    name                 VARCHAR(120) NOT NULL,
    description          VARCHAR(400) NOT NULL DEFAULT '',
    pattern              VARCHAR(32) NOT NULL
                         CHECK (pattern IN ('smoke', 'load', 'stress', 'spike', 'endurance', 'custom')),
    load_model           VARCHAR(16) NOT NULL
                         CHECK (load_model IN ('vu', 'rps')),
    execution_engine     VARCHAR(64) NOT NULL DEFAULT 'apache-jmeter-5.6.3',
    virtual_users        INTEGER CHECK (virtual_users IS NULL OR virtual_users >= 1),
    target_rps           NUMERIC(12, 2) CHECK (target_rps IS NULL OR target_rps > 0),
    concurrency_limit    INTEGER CHECK (concurrency_limit IS NULL OR concurrency_limit >= 1),
    ramp_up_seconds      INTEGER NOT NULL DEFAULT 0 CHECK (ramp_up_seconds >= 0),
    duration_seconds     INTEGER NOT NULL CHECK (duration_seconds >= 1),
    warm_up_seconds      INTEGER NOT NULL DEFAULT 0 CHECK (warm_up_seconds >= 0),
    cool_down_seconds    INTEGER NOT NULL DEFAULT 0 CHECK (cool_down_seconds >= 0),
    pacing_ms            INTEGER NOT NULL DEFAULT 0 CHECK (pacing_ms >= 0),
    think_time_ms        INTEGER NOT NULL DEFAULT 0 CHECK (think_time_ms >= 0),
    stage_execution_mode VARCHAR(24) NOT NULL DEFAULT 'sequential'
                         CHECK (stage_execution_mode IN ('sequential')),
    policy_overrides_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    metadata_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
    definition_hash      VARCHAR(64) NOT NULL,
    created_by           VARCHAR(128) NOT NULL DEFAULT 'dashboard-admin',
    is_active            BOOLEAN NOT NULL DEFAULT TRUE,
    deleted_at           TIMESTAMPTZ,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_perf_workload_key_version UNIQUE (workload_key, version_number),
    -- Prevent conflicting VU and RPS top-level targets at database layer
    CONSTRAINT chk_perf_workload_no_conflict CHECK (
        NOT (virtual_users IS NOT NULL AND target_rps IS NOT NULL)
    )
);

DROP TRIGGER IF EXISTS trg_perf_workload_definitions_updated_at ON perf_workload_definitions;
CREATE TRIGGER trg_perf_workload_definitions_updated_at
    BEFORE UPDATE ON perf_workload_definitions
    FOR EACH ROW
    EXECUTE FUNCTION perf_set_updated_at();

-- Database-enforced immutability: once a workload version is persisted, its load
-- specification fields can NEVER be modified in place. Updates must create version+1.
CREATE OR REPLACE FUNCTION perf_workload_definitions_enforce_immutable()
RETURNS TRIGGER AS $$
BEGIN
    IF (
        OLD.workload_key IS DISTINCT FROM NEW.workload_key OR
        OLD.version_number IS DISTINCT FROM NEW.version_number OR
        OLD.application_id IS DISTINCT FROM NEW.application_id OR
        OLD.environment_id IS DISTINCT FROM NEW.environment_id OR
        OLD.name IS DISTINCT FROM NEW.name OR
        OLD.pattern IS DISTINCT FROM NEW.pattern OR
        OLD.load_model IS DISTINCT FROM NEW.load_model OR
        OLD.execution_engine IS DISTINCT FROM NEW.execution_engine OR
        OLD.virtual_users IS DISTINCT FROM NEW.virtual_users OR
        OLD.target_rps IS DISTINCT FROM NEW.target_rps OR
        OLD.concurrency_limit IS DISTINCT FROM NEW.concurrency_limit OR
        OLD.ramp_up_seconds IS DISTINCT FROM NEW.ramp_up_seconds OR
        OLD.duration_seconds IS DISTINCT FROM NEW.duration_seconds OR
        OLD.warm_up_seconds IS DISTINCT FROM NEW.warm_up_seconds OR
        OLD.cool_down_seconds IS DISTINCT FROM NEW.cool_down_seconds OR
        OLD.pacing_ms IS DISTINCT FROM NEW.pacing_ms OR
        OLD.think_time_ms IS DISTINCT FROM NEW.think_time_ms OR
        OLD.stage_execution_mode IS DISTINCT FROM NEW.stage_execution_mode OR
        OLD.definition_hash IS DISTINCT FROM NEW.definition_hash
    ) THEN
        RAISE EXCEPTION 'perf_workload_definitions rows are immutable; create a new version instead of mutating version % of %',
            OLD.version_number, OLD.workload_key;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_perf_workload_definitions_immutable ON perf_workload_definitions;
CREATE TRIGGER trg_perf_workload_definitions_immutable
    BEFORE UPDATE ON perf_workload_definitions
    FOR EACH ROW
    EXECUTE FUNCTION perf_workload_definitions_enforce_immutable();

-- -----------------------------------------------------------------------------
-- 3. Immutable Sequential Workload Stages
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS perf_workload_stages (
    id                     BIGSERIAL PRIMARY KEY,
    workload_definition_id BIGINT NOT NULL
                           REFERENCES perf_workload_definitions (id) ON DELETE RESTRICT ON UPDATE CASCADE,
    stage_key              VARCHAR(64) NOT NULL,
    name                   VARCHAR(120) NOT NULL,
    execution_order        INTEGER NOT NULL CHECK (execution_order >= 1),
    duration_seconds       INTEGER NOT NULL CHECK (duration_seconds >= 1),
    ramp_up_seconds        INTEGER NOT NULL DEFAULT 0 CHECK (ramp_up_seconds >= 0),
    target_vus             INTEGER CHECK (target_vus IS NULL OR target_vus >= 1),
    target_rps             NUMERIC(12, 2) CHECK (target_rps IS NULL OR target_rps > 0),
    pacing_ms              INTEGER CHECK (pacing_ms IS NULL OR pacing_ms >= 0),
    think_time_ms          INTEGER CHECK (think_time_ms IS NULL OR think_time_ms >= 0),
    metadata_json          JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_perf_stage_order UNIQUE (workload_definition_id, execution_order),
    CONSTRAINT uq_perf_stage_key UNIQUE (workload_definition_id, stage_key),
    CONSTRAINT chk_perf_stage_single_target CHECK (
        (target_vus IS NOT NULL AND target_rps IS NULL)
        OR (target_vus IS NULL AND target_rps IS NOT NULL)
    )
);

CREATE OR REPLACE FUNCTION perf_workload_stages_enforce_immutable()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'perf_workload_stages rows are immutable; create a new workload version instead';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_perf_workload_stages_immutable ON perf_workload_stages;
CREATE TRIGGER trg_perf_workload_stages_immutable
    BEFORE UPDATE ON perf_workload_stages
    FOR EACH ROW
    EXECUTE FUNCTION perf_workload_stages_enforce_immutable();

-- -----------------------------------------------------------------------------
-- 4. Engine-Independent User Journeys & Safe Steps
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS perf_journeys (
    id              BIGSERIAL PRIMARY KEY,
    journey_key     VARCHAR(64) NOT NULL,
    version_number  INTEGER NOT NULL DEFAULT 1 CHECK (version_number >= 1),
    is_latest       BOOLEAN NOT NULL DEFAULT TRUE,
    application_id  VARCHAR(64) NOT NULL
                    REFERENCES perf_applications (id) ON DELETE RESTRICT ON UPDATE CASCADE,
    environment_id  VARCHAR(64)
                    REFERENCES perf_environments (id) ON DELETE RESTRICT ON UPDATE CASCADE,
    name            VARCHAR(120) NOT NULL,
    description     VARCHAR(400) NOT NULL DEFAULT '',
    weight          INTEGER NOT NULL DEFAULT 100 CHECK (weight >= 1 AND weight <= 100),
    metadata_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
    is_active       BOOLEAN NOT NULL DEFAULT TRUE,
    deleted_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_perf_journey_key_version UNIQUE (journey_key, version_number)
);

DROP TRIGGER IF EXISTS trg_perf_journeys_updated_at ON perf_journeys;
CREATE TRIGGER trg_perf_journeys_updated_at
    BEFORE UPDATE ON perf_journeys
    FOR EACH ROW
    EXECUTE FUNCTION perf_set_updated_at();

CREATE TABLE IF NOT EXISTS perf_journey_steps (
    id                    BIGSERIAL PRIMARY KEY,
    journey_id            BIGINT NOT NULL
                          REFERENCES perf_journeys (id) ON DELETE RESTRICT ON UPDATE CASCADE,
    step_key              VARCHAR(64) NOT NULL,
    name                  VARCHAR(120) NOT NULL,
    execution_order       INTEGER NOT NULL CHECK (execution_order >= 1),
    step_type             VARCHAR(32) NOT NULL
                          CHECK (step_type IN ('http_request', 'think_time', 'assertion')),
    http_method           VARCHAR(16)
                          CHECK (http_method IS NULL OR http_method IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD')),
    request_path          VARCHAR(512),
    headers_json          JSONB NOT NULL DEFAULT '{}'::jsonb,
    payload_template_json JSONB,
    think_time_ms         INTEGER CHECK (think_time_ms IS NULL OR think_time_ms >= 0),
    assertions_json       JSONB NOT NULL DEFAULT '[]'::jsonb,
    extractors_json       JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_perf_journey_step_order UNIQUE (journey_id, execution_order),
    CONSTRAINT uq_perf_journey_step_key UNIQUE (journey_id, step_key)
);

DROP TRIGGER IF EXISTS trg_perf_journey_steps_updated_at ON perf_journey_steps;
CREATE TRIGGER trg_perf_journey_steps_updated_at
    BEFORE UPDATE ON perf_journey_steps
    FOR EACH ROW
    EXECUTE FUNCTION perf_set_updated_at();

-- -----------------------------------------------------------------------------
-- 5. Versioned Datasets (Metadata & References Only; No Raw PII)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS perf_datasets (
    id              BIGSERIAL PRIMARY KEY,
    dataset_key     VARCHAR(64) NOT NULL,
    version_number  INTEGER NOT NULL DEFAULT 1 CHECK (version_number >= 1),
    application_id  VARCHAR(64) NOT NULL
                    REFERENCES perf_applications (id) ON DELETE RESTRICT ON UPDATE CASCADE,
    environment_id  VARCHAR(64)
                    REFERENCES perf_environments (id) ON DELETE RESTRICT ON UPDATE CASCADE,
    name            VARCHAR(120) NOT NULL,
    description     VARCHAR(400) NOT NULL DEFAULT '',
    format          VARCHAR(16) NOT NULL DEFAULT 'csv' CHECK (format IN ('csv', 'json')),
    storage_path    VARCHAR(512) NOT NULL,
    sharing_mode    VARCHAR(32) NOT NULL DEFAULT 'shared'
                    CHECK (sharing_mode IN ('shared', 'per_thread', 'unique_once')),
    recycle_on_eof  BOOLEAN NOT NULL DEFAULT TRUE,
    row_count       INTEGER CHECK (row_count IS NULL OR row_count >= 0),
    columns_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
    checksum_sha256 VARCHAR(64),
    is_active       BOOLEAN NOT NULL DEFAULT TRUE,
    deleted_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_perf_dataset_key_version UNIQUE (dataset_key, version_number)
);

DROP TRIGGER IF EXISTS trg_perf_datasets_updated_at ON perf_datasets;
CREATE TRIGGER trg_perf_datasets_updated_at
    BEFORE UPDATE ON perf_datasets
    FOR EACH ROW
    EXECUTE FUNCTION perf_set_updated_at();

-- -----------------------------------------------------------------------------
-- 6. Link Performance Runs to Immutable Workload Versions & Execution Contract
--    ON DELETE RESTRICT prevents accidental deletion of referenced workloads.
-- -----------------------------------------------------------------------------
ALTER TABLE perf_runs
    ADD COLUMN IF NOT EXISTS workload_definition_id BIGINT
        REFERENCES perf_workload_definitions (id) ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD COLUMN IF NOT EXISTS workload_key VARCHAR(64),
    ADD COLUMN IF NOT EXISTS workload_version INTEGER,
    ADD COLUMN IF NOT EXISTS execution_contract_json JSONB;
