-- =============================================================================
-- Migration 007: PEDP P5 Enterprise Observability, APM & Telemetry Foundation
--
-- Strictly additive migration preserving all synthetic Billing tables (claims,
-- payments) and all P1-P4.2 perf_* tables.
--
-- Introduces:
--   1. perf_observability_providers      — Extensible provider configs + AES-256-GCM credentials
--   2. perf_observability_mappings       — PEDP App/Env -> Provider Service/Env/Infra/DB/Runtime
--   3. perf_telemetry_collection_runs    — Durable collection lifecycle & duplicate-claim guard
--   4. perf_telemetry_snapshots          — Immutable historical run-level telemetry snapshots
--   5. perf_telemetry_metrics            — Normalized UTC time-series points (idempotent)
--   6. perf_telemetry_traces             — Retention-controlled normalized spans (no secrets/payloads)
-- =============================================================================

-- 1. Observability Providers
CREATE TABLE IF NOT EXISTS perf_observability_providers (
  id                          BIGSERIAL PRIMARY KEY,
  provider_key                VARCHAR(128) NOT NULL UNIQUE,
  provider_type               VARCHAR(64) NOT NULL,
  display_name                VARCHAR(255) NOT NULL,
  site                        VARCHAR(128) NOT NULL DEFAULT 'datadoghq.com',
  base_url                    VARCHAR(512) NOT NULL,
  encrypted_credentials_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
  config_json                 JSONB NOT NULL DEFAULT '{}'::jsonb,
  capabilities_json           JSONB NOT NULL DEFAULT '{}'::jsonb,
  health_status               VARCHAR(32) NOT NULL DEFAULT 'unknown',
  last_health_check_at        TIMESTAMPTZ,
  last_health_error           TEXT,
  is_active                   BOOLEAN NOT NULL DEFAULT TRUE,
  archived_at                 TIMESTAMPTZ,
  created_by                  VARCHAR(128) NOT NULL DEFAULT 'system',
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_perf_obs_provider_type
    CHECK (provider_type IN ('datadog', 'prometheus', 'opentelemetry', 'custom')),
  CONSTRAINT chk_perf_obs_provider_health
    CHECK (health_status IN ('healthy', 'degraded', 'unhealthy', 'unknown'))
);

CREATE INDEX IF NOT EXISTS idx_perf_obs_providers_active
  ON perf_observability_providers (is_active, provider_type);

-- 2. Application & Environment Observability Mappings
CREATE TABLE IF NOT EXISTS perf_observability_mappings (
  id                          BIGSERIAL PRIMARY KEY,
  mapping_key                 VARCHAR(128) NOT NULL UNIQUE,
  provider_id                 BIGINT NOT NULL REFERENCES perf_observability_providers(id) ON DELETE RESTRICT,
  application_id              VARCHAR(128) NOT NULL REFERENCES perf_applications(id) ON DELETE RESTRICT,
  environment_id              VARCHAR(128) REFERENCES perf_environments(id) ON DELETE RESTRICT,
  provider_service            VARCHAR(255) NOT NULL,
  provider_env                VARCHAR(128) NOT NULL,
  provider_app_tag            VARCHAR(255),
  infra_entities_json         JSONB NOT NULL DEFAULT '[]'::jsonb,
  db_config_json              JSONB NOT NULL DEFAULT '{}'::jsonb,
  runtime_config_json         JSONB NOT NULL DEFAULT '{}'::jsonb,
  custom_tags_json            JSONB NOT NULL DEFAULT '{}'::jsonb,
  custom_metric_queries_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
  correlation_config_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active                   BOOLEAN NOT NULL DEFAULT TRUE,
  archived_at                 TIMESTAMPTZ,
  created_by                  VARCHAR(128) NOT NULL DEFAULT 'system',
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_perf_obs_mappings_scope
  ON perf_observability_mappings (application_id, environment_id, is_active);

CREATE INDEX IF NOT EXISTS idx_perf_obs_mappings_provider
  ON perf_observability_mappings (provider_id, is_active);

-- 3. Durable Telemetry Collection Lifecycle Runs
CREATE TABLE IF NOT EXISTS perf_telemetry_collection_runs (
  id                          BIGSERIAL PRIMARY KEY,
  collection_uid              VARCHAR(128) NOT NULL UNIQUE,
  run_id                      VARCHAR(128) NOT NULL REFERENCES perf_runs(run_id) ON DELETE CASCADE,
  provider_id                 BIGINT NOT NULL REFERENCES perf_observability_providers(id) ON DELETE RESTRICT,
  mapping_id                  BIGINT REFERENCES perf_observability_mappings(id) ON DELETE SET NULL,
  application_id              VARCHAR(128) NOT NULL,
  environment_id              VARCHAR(128),
  status                      VARCHAR(32) NOT NULL DEFAULT 'PENDING',
  trigger_source              VARCHAR(32) NOT NULL DEFAULT 'manual',
  window_start                TIMESTAMPTZ NOT NULL,
  window_end                  TIMESTAMPTZ NOT NULL,
  correlation_level           VARCHAR(32) NOT NULL DEFAULT 'unavailable',
  correlation_confidence      NUMERIC(5,2) NOT NULL DEFAULT 0,
  correlation_evidence_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
  availability_json           JSONB NOT NULL DEFAULT '{}'::jsonb,
  metrics_collected_count     INTEGER NOT NULL DEFAULT 0,
  traces_collected_count      INTEGER NOT NULL DEFAULT 0,
  partial_errors_json         JSONB NOT NULL DEFAULT '[]'::jsonb,
  error_message               TEXT,
  worker_id                   VARCHAR(128),
  started_at                  TIMESTAMPTZ,
  completed_at                TIMESTAMPTZ,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_perf_tel_col_status
    CHECK (status IN ('PENDING', 'RUNNING', 'COMPLETED', 'PARTIAL', 'FAILED', 'SKIPPED')),
  CONSTRAINT chk_perf_tel_col_trigger
    CHECK (trigger_source IN ('lifecycle_start', 'lifecycle_complete', 'scheduled', 'manual')),
  CONSTRAINT chk_perf_tel_col_corr_level
    CHECK (correlation_level IN ('exact', 'strong_mapping', 'approximate_time_window', 'unavailable')),
  CONSTRAINT chk_perf_tel_col_window
    CHECK (window_end >= window_start)
);

-- Prevents overlapping duplicate active collection for the same run, provider & window
CREATE UNIQUE INDEX IF NOT EXISTS uq_perf_telemetry_active_claim
  ON perf_telemetry_collection_runs (run_id, provider_id, window_start, window_end)
  WHERE status IN ('PENDING', 'RUNNING');

CREATE INDEX IF NOT EXISTS idx_perf_tel_col_run_created
  ON perf_telemetry_collection_runs (run_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_perf_tel_col_provider_status
  ON perf_telemetry_collection_runs (provider_id, status, created_at DESC);

-- 4. Immutable Historical Run Telemetry Snapshots
CREATE TABLE IF NOT EXISTS perf_telemetry_snapshots (
  id                          BIGSERIAL PRIMARY KEY,
  snapshot_uid                VARCHAR(128) NOT NULL UNIQUE,
  collection_run_id           BIGINT NOT NULL REFERENCES perf_telemetry_collection_runs(id) ON DELETE CASCADE,
  run_id                      VARCHAR(128) NOT NULL REFERENCES perf_runs(run_id) ON DELETE CASCADE,
  provider_id                 BIGINT NOT NULL REFERENCES perf_observability_providers(id) ON DELETE RESTRICT,
  mapping_id                  BIGINT REFERENCES perf_observability_mappings(id) ON DELETE SET NULL,
  application_id              VARCHAR(128) NOT NULL,
  environment_id              VARCHAR(128),
  window_start                TIMESTAMPTZ NOT NULL,
  window_end                  TIMESTAMPTZ NOT NULL,
  execution_windows_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
  summary_json                JSONB NOT NULL DEFAULT '{}'::jsonb,
  bottleneck_indicators_json  JSONB NOT NULL DEFAULT '[]'::jsonb,
  coverage_json               JSONB NOT NULL DEFAULT '{}'::jsonb,
  correlation_json            JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_perf_tel_snapshots_run
  ON perf_telemetry_snapshots (run_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_perf_tel_snapshots_app_env
  ON perf_telemetry_snapshots (application_id, environment_id, created_at DESC);

-- Immutability guard: historical snapshots preserve original collection context
CREATE OR REPLACE FUNCTION perf_guard_telemetry_snapshot_immutable()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Historical telemetry snapshots are immutable; collect a new snapshot instead of updating snapshot_uid=%', OLD.snapshot_uid;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_perf_telemetry_snapshots_immutable ON perf_telemetry_snapshots;
CREATE TRIGGER trg_perf_telemetry_snapshots_immutable
  BEFORE UPDATE ON perf_telemetry_snapshots
  FOR EACH ROW
  EXECUTE FUNCTION perf_guard_telemetry_snapshot_immutable();

-- 5. Normalized Time-Series Telemetry Metrics (UTC, Idempotent, NULL != 0)
CREATE TABLE IF NOT EXISTS perf_telemetry_metrics (
  id                          BIGSERIAL PRIMARY KEY,
  snapshot_id                 BIGINT NOT NULL REFERENCES perf_telemetry_snapshots(id) ON DELETE CASCADE,
  run_id                      VARCHAR(128) NOT NULL REFERENCES perf_runs(run_id) ON DELETE CASCADE,
  provider_id                 BIGINT NOT NULL REFERENCES perf_observability_providers(id) ON DELETE RESTRICT,
  application_id              VARCHAR(128) NOT NULL,
  environment_id              VARCHAR(128),
  domain                      VARCHAR(32) NOT NULL,
  metric_name                 VARCHAR(128) NOT NULL,
  unit                        VARCHAR(32) NOT NULL,
  aggregation                 VARCHAR(32) NOT NULL DEFAULT 'avg',
  timestamp_utc               TIMESTAMPTZ NOT NULL,
  value                       DOUBLE PRECISION,
  availability                VARCHAR(32) NOT NULL DEFAULT 'available',
  dimensions_json             JSONB NOT NULL DEFAULT '{}'::jsonb,
  dimensions_hash             VARCHAR(64) NOT NULL,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_perf_tel_metric_domain
    CHECK (domain IN ('apm', 'infrastructure', 'database', 'runtime')),
  CONSTRAINT chk_perf_tel_metric_avail
    CHECK (availability IN ('available', 'unavailable', 'partial', 'unsupported')),
  CONSTRAINT uq_perf_tel_metric_idempotent
    UNIQUE (snapshot_id, domain, metric_name, aggregation, timestamp_utc, dimensions_hash)
);

CREATE INDEX IF NOT EXISTS idx_perf_tel_metrics_run_domain_ts
  ON perf_telemetry_metrics (run_id, domain, metric_name, timestamp_utc ASC);

CREATE INDEX IF NOT EXISTS idx_perf_tel_metrics_app_ts
  ON perf_telemetry_metrics (application_id, environment_id, domain, timestamp_utc DESC);

CREATE INDEX IF NOT EXISTS idx_perf_tel_metrics_snapshot
  ON perf_telemetry_metrics (snapshot_id, domain);

-- 6. Retention-Controlled Normalized Distributed Traces (No Payloads / No Secrets)
CREATE TABLE IF NOT EXISTS perf_telemetry_traces (
  id                          BIGSERIAL PRIMARY KEY,
  snapshot_id                 BIGINT NOT NULL REFERENCES perf_telemetry_snapshots(id) ON DELETE CASCADE,
  run_id                      VARCHAR(128) NOT NULL REFERENCES perf_runs(run_id) ON DELETE CASCADE,
  provider_id                 BIGINT NOT NULL REFERENCES perf_observability_providers(id) ON DELETE RESTRICT,
  application_id              VARCHAR(128) NOT NULL,
  environment_id              VARCHAR(128),
  trace_id                    VARCHAR(128) NOT NULL,
  span_id                     VARCHAR(128) NOT NULL,
  parent_span_id              VARCHAR(128),
  service_name                VARCHAR(255) NOT NULL,
  operation_name              VARCHAR(255) NOT NULL,
  resource_name               VARCHAR(512),
  start_timestamp_utc         TIMESTAMPTZ NOT NULL,
  duration_ms                 DOUBLE PRECISION NOT NULL,
  status                      VARCHAR(32) NOT NULL DEFAULT 'ok',
  is_error                    BOOLEAN NOT NULL DEFAULT FALSE,
  correlation_level           VARCHAR(32) NOT NULL DEFAULT 'approximate_time_window',
  provider_url                VARCHAR(1024),
  attributes_json             JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_perf_tel_trace_span
    UNIQUE (snapshot_id, trace_id, span_id)
);

CREATE INDEX IF NOT EXISTS idx_perf_tel_traces_run_start
  ON perf_telemetry_traces (run_id, start_timestamp_utc DESC);

CREATE INDEX IF NOT EXISTS idx_perf_tel_traces_service_err
  ON perf_telemetry_traces (application_id, service_name, is_error, start_timestamp_utc DESC);
