-- =============================================================================
-- PEDP P4.1 Migration 005: Workload Domain Indexes & Latest-Version Uniqueness
-- =============================================================================

-- Guarantee at most one latest active version per logical workload_key
CREATE UNIQUE INDEX IF NOT EXISTS uq_perf_workload_latest_active
    ON perf_workload_definitions (workload_key)
    WHERE is_latest = TRUE AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_perf_workload_app_env
    ON perf_workload_definitions (application_id, environment_id, is_latest, deleted_at);

CREATE INDEX IF NOT EXISTS idx_perf_workload_pattern_model
    ON perf_workload_definitions (pattern, load_model, is_latest)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_perf_workload_key_version_desc
    ON perf_workload_definitions (workload_key, version_number DESC);

CREATE INDEX IF NOT EXISTS idx_perf_workload_stages_order
    ON perf_workload_stages (workload_definition_id, execution_order ASC);

-- Journeys & steps
CREATE UNIQUE INDEX IF NOT EXISTS uq_perf_journey_latest_active
    ON perf_journeys (journey_key)
    WHERE is_latest = TRUE AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_perf_journeys_app_env
    ON perf_journeys (application_id, environment_id, is_latest, deleted_at);

CREATE INDEX IF NOT EXISTS idx_perf_journey_steps_order
    ON perf_journey_steps (journey_id, execution_order ASC);

-- Datasets
CREATE INDEX IF NOT EXISTS idx_perf_datasets_app_env
    ON perf_datasets (application_id, environment_id, is_active, deleted_at);

-- Runs -> Workload definition lookup
CREATE INDEX IF NOT EXISTS idx_perf_runs_workload_def
    ON perf_runs (workload_definition_id)
    WHERE workload_definition_id IS NOT NULL;
