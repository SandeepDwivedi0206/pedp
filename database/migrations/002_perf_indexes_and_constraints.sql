-- =============================================================================
-- PEDP P3 Migration 002: Performance Platform Indexes & Uniqueness Guards
-- Supports FIFO scheduling, lease tracking, run history, audit queries,
-- application/environment lookups, and active baseline resolution.
-- =============================================================================

-- Applications & Environments lookups
CREATE INDEX IF NOT EXISTS idx_perf_apps_active
    ON perf_applications (is_active, deleted_at, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_perf_envs_app_name_active
    ON perf_environments (application_id, LOWER(name))
    WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_perf_envs_app_default_active
    ON perf_environments (application_id)
    WHERE is_default = TRUE AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_perf_envs_app_active
    ON perf_environments (application_id, is_active, deleted_at);

CREATE INDEX IF NOT EXISTS idx_perf_creds_env_active
    ON perf_application_credentials (environment_id, is_active);

-- Performance Runs: status, creation time, application/environment lookups, active process ownership
CREATE INDEX IF NOT EXISTS idx_perf_runs_status_created_at
    ON perf_runs (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_perf_runs_created_at_desc
    ON perf_runs (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_perf_runs_app_env_scenario
    ON perf_runs (application_id, environment_id, scenario, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_perf_runs_active_worker
    ON perf_runs (worker_id, status)
    WHERE status IN ('QUEUED', 'STARTING', 'RUNNING', 'STOPPING');

-- Durable Execution Queue: FIFO ordering, status, and active lease monitoring
CREATE INDEX IF NOT EXISTS idx_perf_queue_fifo
    ON perf_execution_queue (status, priority DESC, enqueued_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_perf_queue_active_leases
    ON perf_execution_queue (status, lease_expires_at ASC)
    WHERE status IN ('CLAIMED', 'RUNNING');

CREATE INDEX IF NOT EXISTS idx_perf_queue_worker
    ON perf_execution_queue (worker_id, status);

-- Audit Events: entity lookups, chronological ordering, action & correlation ID lookups
CREATE INDEX IF NOT EXISTS idx_perf_audit_entity
    ON perf_audit_events (entity_type, entity_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_perf_audit_created_at
    ON perf_audit_events (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_perf_audit_action_created
    ON perf_audit_events (action, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_perf_audit_correlation
    ON perf_audit_events (correlation_id)
    WHERE correlation_id IS NOT NULL;

-- SLA Profiles & Baselines lookups
CREATE INDEX IF NOT EXISTS idx_perf_sla_lookup
    ON perf_sla_profiles (application_id, environment_id, scenario, is_active, version DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_perf_baselines_active_scope
    ON perf_baselines (application_id, environment_id, scenario)
    WHERE is_active = TRUE;

CREATE INDEX IF NOT EXISTS idx_perf_baselines_lookup
    ON perf_baselines (application_id, environment_id, scenario, version DESC);

CREATE INDEX IF NOT EXISTS idx_perf_baselines_run_id
    ON perf_baselines (run_id);
