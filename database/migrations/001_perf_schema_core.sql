-- =============================================================================
-- PEDP P3 Migration 001: Core Performance Platform Relational Schema (perf_*)
-- Isolated from synthetic Billing domain tables (claims, payments).
-- PostgreSQL 16+
-- =============================================================================

-- Ensure shared updated_at trigger helper exists (idempotent with 01_schema.sql)
CREATE OR REPLACE FUNCTION perf_set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- -----------------------------------------------------------------------------
-- 1. Applications, Environments, and Encrypted Credentials
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS perf_applications (
    id              VARCHAR(64) PRIMARY KEY,
    name            VARCHAR(120) NOT NULL,
    description     VARCHAR(400) NOT NULL DEFAULT '',
    built_in        BOOLEAN NOT NULL DEFAULT FALSE,
    is_active       BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at      TIMESTAMPTZ
);

DROP TRIGGER IF EXISTS trg_perf_applications_updated_at ON perf_applications;
CREATE TRIGGER trg_perf_applications_updated_at
    BEFORE UPDATE ON perf_applications
    FOR EACH ROW
    EXECUTE FUNCTION perf_set_updated_at();

CREATE TABLE IF NOT EXISTS perf_environments (
    id                        VARCHAR(64) PRIMARY KEY,
    application_id            VARCHAR(64) NOT NULL
                              REFERENCES perf_applications (id) ON DELETE RESTRICT ON UPDATE CASCADE,
    name                      VARCHAR(64) NOT NULL DEFAULT 'default',
    base_url                  TEXT NOT NULL,
    health_path               VARCHAR(255) NOT NULL DEFAULT '/health',
    endpoints_json            JSONB NOT NULL DEFAULT '[]'::jsonb,
    non_sensitive_headers_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    is_active                 BOOLEAN NOT NULL DEFAULT TRUE,
    is_default                BOOLEAN NOT NULL DEFAULT FALSE,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at                TIMESTAMPTZ,
    CONSTRAINT chk_perf_env_endpoints_array CHECK (jsonb_typeof(endpoints_json) = 'array'),
    CONSTRAINT chk_perf_env_headers_object CHECK (jsonb_typeof(non_sensitive_headers_json) = 'object')
);

DROP TRIGGER IF EXISTS trg_perf_environments_updated_at ON perf_environments;
CREATE TRIGGER trg_perf_environments_updated_at
    BEFORE UPDATE ON perf_environments
    FOR EACH ROW
    EXECUTE FUNCTION perf_set_updated_at();

CREATE TABLE IF NOT EXISTS perf_application_credentials (
    id                BIGSERIAL PRIMARY KEY,
    application_id    VARCHAR(64) NOT NULL
                      REFERENCES perf_applications (id) ON DELETE RESTRICT ON UPDATE CASCADE,
    environment_id    VARCHAR(64) NOT NULL
                      REFERENCES perf_environments (id) ON DELETE CASCADE ON UPDATE CASCADE,
    header_name       VARCHAR(64) NOT NULL,
    storage_mode      VARCHAR(24) NOT NULL
                      CHECK (storage_mode IN ('aes-256-gcm', 'env-ref')),
    encrypted_payload JSONB,
    secret_ref        VARCHAR(160),
    key_version       VARCHAR(16) NOT NULL DEFAULT 'v1',
    is_active         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_perf_creds_env_header UNIQUE (environment_id, header_name),
    -- Structural database guard: NEVER allow plaintext secrets in perf_application_credentials
    CONSTRAINT chk_perf_creds_no_plaintext CHECK (
        (
            storage_mode = 'aes-256-gcm'
            AND encrypted_payload IS NOT NULL
            AND jsonb_typeof(encrypted_payload) = 'object'
            AND encrypted_payload->>'__enc' = 'v1'
            AND encrypted_payload ? 'iv'
            AND encrypted_payload ? 'tag'
            AND encrypted_payload ? 'data'
            AND secret_ref IS NULL
        )
        OR (
            storage_mode = 'env-ref'
            AND secret_ref IS NOT NULL
            AND secret_ref LIKE 'env:%'
            AND encrypted_payload IS NULL
        )
    )
);

DROP TRIGGER IF EXISTS trg_perf_application_credentials_updated_at ON perf_application_credentials;
CREATE TRIGGER trg_perf_application_credentials_updated_at
    BEFORE UPDATE ON perf_application_credentials
    FOR EACH ROW
    EXECUTE FUNCTION perf_set_updated_at();

-- -----------------------------------------------------------------------------
-- 2. Performance Runs (Authoritative Durable Execution History)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS perf_runs (
    run_id                   VARCHAR(80) PRIMARY KEY,
    application_id           VARCHAR(64) NOT NULL
                             REFERENCES perf_applications (id) ON DELETE RESTRICT ON UPDATE CASCADE,
    environment_id           VARCHAR(64) NOT NULL
                             REFERENCES perf_environments (id) ON DELETE RESTRICT ON UPDATE CASCADE,
    application_name         VARCHAR(120) NOT NULL,
    environment_name         VARCHAR(64) NOT NULL DEFAULT 'default',
    scenario                 VARCHAR(64) NOT NULL,
    test_type                VARCHAR(32) NOT NULL DEFAULT 'load',
    execution_engine         VARCHAR(64) NOT NULL DEFAULT 'apache-jmeter-5.6.3',
    plan_file                VARCHAR(160),
    status                   VARCHAR(24) NOT NULL DEFAULT 'QUEUED'
                             CHECK (status IN (
                                 'QUEUED',
                                 'STARTING',
                                 'RUNNING',
                                 'STOPPING',
                                 'COMPLETED',
                                 'FAILED',
                                 'CANCELLED'
                             )),
    workload_config          JSONB NOT NULL DEFAULT '{}'::jsonb,
    config_snapshot          JSONB NOT NULL DEFAULT '{}'::jsonb,
    requested_target         TEXT NOT NULL,
    authorized_target_meta   JSONB NOT NULL DEFAULT '{}'::jsonb,
    requested_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    started_at               TIMESTAMPTZ,
    completed_at             TIMESTAMPTZ,
    elapsed_seconds          NUMERIC(12, 2) NOT NULL DEFAULT 0,
    queue_position           INTEGER,
    worker_id                VARCHAR(128),
    process_pid              INTEGER,
    process_started_at       TIMESTAMPTZ,
    process_fingerprint      VARCHAR(256),
    egress_proxy_port        INTEGER,
    exit_code                INTEGER,
    exit_signal              VARCHAR(32),
    summary_json             JSONB,
    infra_snapshot_json      JSONB,
    state_history_json       JSONB NOT NULL DEFAULT '[]'::jsonb,
    artifacts_json           JSONB NOT NULL DEFAULT '{}'::jsonb,
    has_html_report          BOOLEAN NOT NULL DEFAULT FALSE,
    data_quality_status      VARCHAR(32) NOT NULL DEFAULT 'pending'
                             CHECK (data_quality_status IN (
                                 'pending',
                                 'valid',
                                 'partial',
                                 'zero_requests',
                                 'malformed',
                                 'missing',
                                 'corrupt'
                             )),
    data_quality_json        JSONB,
    failure_diagnostics      JSONB,
    error_message            TEXT,
    safety_guard_tripped     BOOLEAN NOT NULL DEFAULT FALSE,
    safety_guard_reason      TEXT,
    cancelled_by             VARCHAR(128),
    cancellation_reason      TEXT,
    recovery_status          VARCHAR(64),
    recovery_notes           TEXT,
    retention_class          VARCHAR(32) NOT NULL DEFAULT 'standard',
    artifacts_purged_at      TIMESTAMPTZ,
    created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_perf_runs_updated_at ON perf_runs;
CREATE TRIGGER trg_perf_runs_updated_at
    BEFORE UPDATE ON perf_runs
    FOR EACH ROW
    EXECUTE FUNCTION perf_set_updated_at();

-- -----------------------------------------------------------------------------
-- 3. Durable Execution Queue (FIFO + Transactional Leasing)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS perf_execution_queue (
    id                BIGSERIAL PRIMARY KEY,
    run_id            VARCHAR(80) NOT NULL UNIQUE
                      REFERENCES perf_runs (run_id) ON DELETE CASCADE ON UPDATE CASCADE,
    idempotency_key   VARCHAR(128) UNIQUE,
    status            VARCHAR(24) NOT NULL DEFAULT 'QUEUED'
                      CHECK (status IN (
                          'QUEUED',
                          'CLAIMED',
                          'RUNNING',
                          'COMPLETED',
                          'FAILED',
                          'CANCELLED',
                          'EXPIRED'
                      )),
    priority          INTEGER NOT NULL DEFAULT 0,
    enqueued_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    claimed_at        TIMESTAMPTZ,
    started_at        TIMESTAMPTZ,
    completed_at      TIMESTAMPTZ,
    worker_id         VARCHAR(128),
    lease_expires_at  TIMESTAMPTZ,
    retry_count       INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
    max_retries       INTEGER NOT NULL DEFAULT 0 CHECK (max_retries >= 0),
    execution_started BOOLEAN NOT NULL DEFAULT FALSE,
    failure_reason    TEXT,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_perf_execution_queue_updated_at ON perf_execution_queue;
CREATE TRIGGER trg_perf_execution_queue_updated_at
    BEFORE UPDATE ON perf_execution_queue
    FOR EACH ROW
    EXECUTE FUNCTION perf_set_updated_at();

-- -----------------------------------------------------------------------------
-- 4. Persistent Append-Only Audit Events
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS perf_audit_events (
    id              BIGSERIAL PRIMARY KEY,
    event_uid       VARCHAR(32) NOT NULL UNIQUE,
    actor           VARCHAR(128) NOT NULL DEFAULT 'system',
    action          VARCHAR(128) NOT NULL,
    entity_type     VARCHAR(64),
    entity_id       VARCHAR(128),
    outcome         VARCHAR(64) NOT NULL DEFAULT 'allowed',
    correlation_id  VARCHAR(128),
    source_ip       VARCHAR(64),
    metadata_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Enforce append-only semantics from application workflows.
-- Only an explicit retention transaction setting pedp.allow_audit_retention_delete = 'on'
-- may prune expired audit records.
CREATE OR REPLACE FUNCTION perf_audit_events_enforce_append_only()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        RAISE EXCEPTION 'perf_audit_events is append-only; UPDATE operations are prohibited';
    END IF;
    IF TG_OP = 'DELETE' THEN
        IF current_setting('pedp.allow_audit_retention_delete', true) = 'on' THEN
            RETURN OLD;
        END IF;
        RAISE EXCEPTION 'perf_audit_events is append-only; DELETE requires explicit retention policy authorization';
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_perf_audit_events_append_only ON perf_audit_events;
CREATE TRIGGER trg_perf_audit_events_append_only
    BEFORE UPDATE OR DELETE ON perf_audit_events
    FOR EACH ROW
    EXECUTE FUNCTION perf_audit_events_enforce_append_only();

-- -----------------------------------------------------------------------------
-- 5. Persistent SLA Profiles & Versioned Performance Baselines
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS perf_sla_profiles (
    id                  BIGSERIAL PRIMARY KEY,
    profile_key         VARCHAR(128) NOT NULL UNIQUE,
    application_id      VARCHAR(64) NOT NULL
                        REFERENCES perf_applications (id) ON DELETE RESTRICT ON UPDATE CASCADE,
    environment_id      VARCHAR(64) NOT NULL
                        REFERENCES perf_environments (id) ON DELETE RESTRICT ON UPDATE CASCADE,
    scenario            VARCHAR(64) NOT NULL,
    name                VARCHAR(128) NOT NULL,
    p95_latency_ms      NUMERIC(12, 2),
    p99_latency_ms      NUMERIC(12, 2),
    avg_latency_ms      NUMERIC(12, 2),
    min_throughput_rps  NUMERIC(12, 2),
    max_error_rate_pct  NUMERIC(6, 3),
    cpu_warning_pct     NUMERIC(5, 2),
    memory_warning_pct  NUMERIC(5, 2),
    db_query_p95_ms     NUMERIC(12, 2),
    units_json          JSONB NOT NULL DEFAULT '{"latency":"ms","throughput":"req/s","errorRate":"%"}'::jsonb,
    version             INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    is_active           BOOLEAN NOT NULL DEFAULT TRUE,
    created_by          VARCHAR(128) NOT NULL DEFAULT 'dashboard-admin',
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_perf_sla_profiles_updated_at ON perf_sla_profiles;
CREATE TRIGGER trg_perf_sla_profiles_updated_at
    BEFORE UPDATE ON perf_sla_profiles
    FOR EACH ROW
    EXECUTE FUNCTION perf_set_updated_at();

CREATE TABLE IF NOT EXISTS perf_baselines (
    id               BIGSERIAL PRIMARY KEY,
    application_id   VARCHAR(64) NOT NULL
                     REFERENCES perf_applications (id) ON DELETE RESTRICT ON UPDATE CASCADE,
    environment_id   VARCHAR(64) NOT NULL
                     REFERENCES perf_environments (id) ON DELETE RESTRICT ON UPDATE CASCADE,
    scenario         VARCHAR(64) NOT NULL,
    run_id           VARCHAR(80) NOT NULL
                     REFERENCES perf_runs (run_id) ON DELETE RESTRICT ON UPDATE CASCADE,
    version          INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    is_active        BOOLEAN NOT NULL DEFAULT TRUE,
    metrics_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
    units_json       JSONB NOT NULL DEFAULT '{"latency":"ms","throughput":"req/s","errorRate":"%"}'::jsonb,
    promoted_by      VARCHAR(128) NOT NULL DEFAULT 'dashboard-admin',
    promotion_reason TEXT NOT NULL DEFAULT '',
    superseded_by_id BIGINT REFERENCES perf_baselines (id) ON DELETE SET NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_perf_baselines_scope_version UNIQUE (application_id, environment_id, scenario, version)
);

DROP TRIGGER IF EXISTS trg_perf_baselines_updated_at ON perf_baselines;
CREATE TRIGGER trg_perf_baselines_updated_at
    BEFORE UPDATE ON perf_baselines
    FOR EACH ROW
    EXECUTE FUNCTION perf_set_updated_at();
