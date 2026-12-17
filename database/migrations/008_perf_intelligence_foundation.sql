-- =============================================================================
-- Migration 008: PEDP P6 Performance Intelligence, Anomaly Detection & RCA
--
-- Strictly additive migration preserving all synthetic Billing tables (claims,
-- payments) and all P1-P5 perf_* tables.
--
-- Introduces:
--   1. perf_analysis_runs                   — Durable versioned analysis lifecycle
--   2. perf_analysis_baseline_comparisons   — Compatibility-checked baseline deltas
--   3. perf_analysis_evidence               — Normalized cross-domain evidence records
--   4. perf_analysis_findings               — Regressions, anomalies, bottlenecks, SLA
--   5. perf_analysis_hypotheses             — Deterministic & AI-advisory RCA hypotheses
--   6. perf_analysis_recommendations        — Evidence-backed engineering actions
--   7. perf_analysis_scores                 — Transparent deterministic scorecard
-- =============================================================================

-- 1. Durable Analysis Runs
CREATE TABLE IF NOT EXISTS perf_analysis_runs (
  id                          BIGSERIAL PRIMARY KEY,
  analysis_uid                VARCHAR(128) NOT NULL UNIQUE,
  run_id                      VARCHAR(128) NOT NULL REFERENCES perf_runs(run_id) ON DELETE CASCADE,
  application_id              VARCHAR(128) NOT NULL REFERENCES perf_applications(id) ON DELETE RESTRICT,
  environment_id              VARCHAR(128) REFERENCES perf_environments(id) ON DELETE RESTRICT,
  baseline_run_id             VARCHAR(128) REFERENCES perf_runs(run_id) ON DELETE SET NULL,
  analysis_version            INTEGER NOT NULL DEFAULT 1,
  config_version              VARCHAR(64) NOT NULL DEFAULT 'intel-cfg-1.0.0',
  algorithm_version           VARCHAR(64) NOT NULL DEFAULT 'p6-1.0.0',
  config_hash                 VARCHAR(64) NOT NULL,
  status                      VARCHAR(40) NOT NULL DEFAULT 'QUEUED',
  verdict                     VARCHAR(32) NOT NULL DEFAULT 'PENDING',
  overall_score               NUMERIC(5,2),
  score_grade                 VARCHAR(8),
  regression_count            INTEGER NOT NULL DEFAULT 0,
  critical_finding_count      INTEGER NOT NULL DEFAULT 0,
  anomaly_count               INTEGER NOT NULL DEFAULT 0,
  sla_status                  VARCHAR(32) NOT NULL DEFAULT 'not_configured',
  ai_enabled                  BOOLEAN NOT NULL DEFAULT FALSE,
  ai_status                   VARCHAR(32) NOT NULL DEFAULT 'skipped',
  ai_provider                 VARCHAR(64),
  ai_model                    VARCHAR(128),
  ai_fallback_reason          TEXT,
  data_coverage_json          JSONB NOT NULL DEFAULT '{}'::jsonb,
  sla_impact_json             JSONB NOT NULL DEFAULT '{}'::jsonb,
  summary_json                JSONB NOT NULL DEFAULT '{}'::jsonb,
  sanitized_context_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
  state_history_json          JSONB NOT NULL DEFAULT '[]'::jsonb,
  error_message               TEXT,
  worker_id                   VARCHAR(128),
  triggered_by                VARCHAR(128) NOT NULL DEFAULT 'system',
  started_at                  TIMESTAMPTZ,
  completed_at                TIMESTAMPTZ,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_perf_analysis_status
    CHECK (status IN (
      'QUEUED',
      'COLLECTING_CONTEXT',
      'RUNNING_DETERMINISTIC_ANALYSIS',
      'RUNNING_AI_ANALYSIS',
      'COMPLETED',
      'PARTIAL',
      'FAILED'
    )),
  CONSTRAINT chk_perf_analysis_verdict
    CHECK (verdict IN ('PENDING', 'PASS', 'WARN', 'FAIL', 'INCOMPLETE')),
  CONSTRAINT chk_perf_analysis_sla_status
    CHECK (sla_status IN ('compliant', 'warning', 'violated', 'not_configured', 'insufficient_data')),
  CONSTRAINT chk_perf_analysis_ai_status
    CHECK (ai_status IN ('skipped', 'completed', 'fallback', 'failed', 'rejected_validation'))
);

-- Prevent duplicate active analysis jobs for the same run & configuration hash
CREATE UNIQUE INDEX IF NOT EXISTS uq_perf_analysis_active_claim
  ON perf_analysis_runs (run_id, config_hash)
  WHERE status IN (
    'QUEUED',
    'COLLECTING_CONTEXT',
    'RUNNING_DETERMINISTIC_ANALYSIS',
    'RUNNING_AI_ANALYSIS'
  );

CREATE INDEX IF NOT EXISTS idx_perf_analysis_runs_run_ver
  ON perf_analysis_runs (run_id, analysis_version DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_perf_analysis_runs_app_env
  ON perf_analysis_runs (application_id, environment_id, created_at DESC);

-- 2. Baseline Compatibility & Statistical Comparison
CREATE TABLE IF NOT EXISTS perf_analysis_baseline_comparisons (
  id                          BIGSERIAL PRIMARY KEY,
  analysis_run_id             BIGINT NOT NULL REFERENCES perf_analysis_runs(id) ON DELETE CASCADE,
  run_id                      VARCHAR(128) NOT NULL REFERENCES perf_runs(run_id) ON DELETE CASCADE,
  baseline_run_id             VARCHAR(128) REFERENCES perf_runs(run_id) ON DELETE SET NULL,
  baseline_id                 BIGINT REFERENCES perf_baselines(id) ON DELETE SET NULL,
  selection_source            VARCHAR(64) NOT NULL DEFAULT 'none',
  compatibility_status        VARCHAR(32) NOT NULL DEFAULT 'unavailable',
  override_applied            BOOLEAN NOT NULL DEFAULT FALSE,
  override_warning            TEXT,
  compatibility_checks_json   JSONB NOT NULL DEFAULT '[]'::jsonb,
  metric_deltas_json          JSONB NOT NULL DEFAULT '{}'::jsonb,
  endpoint_deltas_json        JSONB NOT NULL DEFAULT '[]'::jsonb,
  statistical_summary_json    JSONB NOT NULL DEFAULT '{}'::jsonb,
  limitations_json            JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_perf_base_cmp_compat
    CHECK (compatibility_status IN (
      'compatible',
      'partially_compatible',
      'incompatible',
      'incompatible_override',
      'unavailable'
    )),
  CONSTRAINT uq_perf_analysis_baseline_cmp
    UNIQUE (analysis_run_id)
);

CREATE INDEX IF NOT EXISTS idx_perf_analysis_base_cmp_run
  ON perf_analysis_baseline_comparisons (run_id, created_at DESC);

-- 3. Normalized Cross-Domain Evidence
CREATE TABLE IF NOT EXISTS perf_analysis_evidence (
  id                          BIGSERIAL PRIMARY KEY,
  analysis_run_id             BIGINT NOT NULL REFERENCES perf_analysis_runs(id) ON DELETE CASCADE,
  run_id                      VARCHAR(128) NOT NULL REFERENCES perf_runs(run_id) ON DELETE CASCADE,
  evidence_uid                VARCHAR(128) NOT NULL,
  domain                      VARCHAR(32) NOT NULL,
  evidence_type               VARCHAR(64) NOT NULL,
  classification              VARCHAR(32) NOT NULL DEFAULT 'observed_fact',
  metric_name                 VARCHAR(128) NOT NULL,
  endpoint_name               VARCHAR(255),
  observed_value              DOUBLE PRECISION,
  baseline_value              DOUBLE PRECISION,
  unit                        VARCHAR(32),
  observation_window_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_provider             VARCHAR(64) NOT NULL DEFAULT 'jmeter',
  correlation_level           VARCHAR(32) NOT NULL DEFAULT 'exact',
  data_availability           VARCHAR(32) NOT NULL DEFAULT 'available',
  trace_references_json       JSONB NOT NULL DEFAULT '[]'::jsonb,
  summary_text                TEXT NOT NULL,
  details_json                JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_perf_evidence_domain
    CHECK (domain IN ('jmeter', 'apm', 'infrastructure', 'database', 'runtime', 'traces', 'sla', 'baseline')),
  CONSTRAINT chk_perf_evidence_class
    CHECK (classification IN ('observed_fact', 'correlation', 'possible_bottleneck', 'confirmed_bottleneck')),
  CONSTRAINT uq_perf_analysis_evidence_uid
    UNIQUE (analysis_run_id, evidence_uid)
);

CREATE INDEX IF NOT EXISTS idx_perf_analysis_evidence_analysis
  ON perf_analysis_evidence (analysis_run_id, domain);

-- 4. Regression, Anomaly, Bottleneck & SLA Findings
CREATE TABLE IF NOT EXISTS perf_analysis_findings (
  id                          BIGSERIAL PRIMARY KEY,
  analysis_run_id             BIGINT NOT NULL REFERENCES perf_analysis_runs(id) ON DELETE CASCADE,
  run_id                      VARCHAR(128) NOT NULL REFERENCES perf_runs(run_id) ON DELETE CASCADE,
  application_id              VARCHAR(128) NOT NULL,
  environment_id              VARCHAR(128),
  finding_uid                 VARCHAR(128) NOT NULL,
  finding_type                VARCHAR(32) NOT NULL,
  detector_name               VARCHAR(128) NOT NULL,
  algorithm_version           VARCHAR(64) NOT NULL DEFAULT 'p6-1.0.0',
  category                    VARCHAR(64) NOT NULL,
  severity                    VARCHAR(32) NOT NULL,
  title                       VARCHAR(255) NOT NULL,
  description                 TEXT NOT NULL,
  metric_name                 VARCHAR(128) NOT NULL,
  endpoint_name               VARCHAR(255),
  baseline_value              DOUBLE PRECISION,
  observed_value              DOUBLE PRECISION,
  absolute_delta              DOUBLE PRECISION,
  percentage_delta            DOUBLE PRECISION,
  threshold_value             DOUBLE PRECISION,
  unit                        VARCHAR(32),
  observation_window_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
  evidence_refs_json          JSONB NOT NULL DEFAULT '[]'::jsonb,
  data_coverage               VARCHAR(32) NOT NULL DEFAULT 'available',
  confidence_level            VARCHAR(32) NOT NULL DEFAULT 'medium',
  details_json                JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_perf_finding_type
    CHECK (finding_type IN ('regression', 'anomaly', 'bottleneck', 'sla_violation')),
  CONSTRAINT chk_perf_finding_severity
    CHECK (severity IN ('informational', 'warning', 'major', 'critical')),
  CONSTRAINT uq_perf_analysis_finding_uid
    UNIQUE (analysis_run_id, finding_uid)
);

CREATE INDEX IF NOT EXISTS idx_perf_analysis_findings_analysis
  ON perf_analysis_findings (analysis_run_id, finding_type, severity);

CREATE INDEX IF NOT EXISTS idx_perf_analysis_findings_app_reg
  ON perf_analysis_findings (application_id, finding_type, created_at DESC);

-- 5. Root Cause Hypotheses (Explicitly Separated from Verified Facts)
CREATE TABLE IF NOT EXISTS perf_analysis_hypotheses (
  id                              BIGSERIAL PRIMARY KEY,
  analysis_run_id                 BIGINT NOT NULL REFERENCES perf_analysis_runs(id) ON DELETE CASCADE,
  run_id                          VARCHAR(128) NOT NULL REFERENCES perf_runs(run_id) ON DELETE CASCADE,
  hypothesis_uid                  VARCHAR(128) NOT NULL,
  source                          VARCHAR(32) NOT NULL DEFAULT 'deterministic',
  rank_order                      INTEGER NOT NULL DEFAULT 1,
  title                           VARCHAR(255) NOT NULL,
  description                     TEXT NOT NULL,
  suspected_component             VARCHAR(128) NOT NULL,
  supporting_evidence_refs_json   JSONB NOT NULL DEFAULT '[]'::jsonb,
  contradicting_evidence_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  confidence_level                VARCHAR(32) NOT NULL DEFAULT 'medium',
  confidence_type                 VARCHAR(32) NOT NULL DEFAULT 'statistical_evidence',
  alternative_explanations_json   JSONB NOT NULL DEFAULT '[]'::jsonb,
  recommended_investigation_json  JSONB NOT NULL DEFAULT '[]'::jsonb,
  data_limitations_json           JSONB NOT NULL DEFAULT '[]'::jsonb,
  validation_status               VARCHAR(32) NOT NULL DEFAULT 'verified',
  created_at                      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_perf_hyp_source
    CHECK (source IN ('deterministic', 'ai_assisted')),
  CONSTRAINT chk_perf_hyp_conf_type
    CHECK (confidence_type IN ('statistical_evidence', 'ai_advisory')),
  CONSTRAINT uq_perf_analysis_hyp_uid
    UNIQUE (analysis_run_id, hypothesis_uid)
);

CREATE INDEX IF NOT EXISTS idx_perf_analysis_hyp_analysis
  ON perf_analysis_hypotheses (analysis_run_id, rank_order ASC);

-- 6. Evidence-Backed Recommendations
CREATE TABLE IF NOT EXISTS perf_analysis_recommendations (
  id                              BIGSERIAL PRIMARY KEY,
  analysis_run_id                 BIGINT NOT NULL REFERENCES perf_analysis_runs(id) ON DELETE CASCADE,
  run_id                          VARCHAR(128) NOT NULL REFERENCES perf_runs(run_id) ON DELETE CASCADE,
  recommendation_uid              VARCHAR(128) NOT NULL,
  source                          VARCHAR(32) NOT NULL DEFAULT 'deterministic',
  title                           VARCHAR(255) NOT NULL,
  description                     TEXT NOT NULL,
  reason                          TEXT NOT NULL,
  supporting_evidence_refs_json   JSONB NOT NULL DEFAULT '[]'::jsonb,
  expected_impact_area            VARCHAR(128) NOT NULL,
  priority                        VARCHAR(32) NOT NULL DEFAULT 'medium',
  confidence                      VARCHAR(32) NOT NULL DEFAULT 'medium',
  validation_experiment           TEXT NOT NULL,
  created_at                      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_perf_rec_source
    CHECK (source IN ('deterministic', 'ai_worded')),
  CONSTRAINT chk_perf_rec_priority
    CHECK (priority IN ('low', 'medium', 'high', 'critical')),
  CONSTRAINT uq_perf_analysis_rec_uid
    UNIQUE (analysis_run_id, recommendation_uid)
);

CREATE INDEX IF NOT EXISTS idx_perf_analysis_rec_analysis
  ON perf_analysis_recommendations (analysis_run_id, priority);

-- 7. Transparent Deterministic Performance Scorecard
CREATE TABLE IF NOT EXISTS perf_analysis_scores (
  id                              BIGSERIAL PRIMARY KEY,
  analysis_run_id                 BIGINT NOT NULL REFERENCES perf_analysis_runs(id) ON DELETE CASCADE,
  run_id                          VARCHAR(128) NOT NULL REFERENCES perf_runs(run_id) ON DELETE CASCADE,
  overall_score                   NUMERIC(5,2),
  grade                           VARCHAR(8) NOT NULL DEFAULT 'N/A',
  scoring_formula_version         VARCHAR(64) NOT NULL DEFAULT 'score-1.0.0',
  weights_json                    JSONB NOT NULL DEFAULT '{}'::jsonb,
  component_scores_json           JSONB NOT NULL DEFAULT '{}'::jsonb,
  metric_contributions_json       JSONB NOT NULL DEFAULT '[]'::jsonb,
  unavailable_components_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
  data_completeness_pct           NUMERIC(5,2) NOT NULL DEFAULT 0,
  created_at                      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_perf_analysis_score
    UNIQUE (analysis_run_id)
);

-- Historical immutability triggers on persisted analysis artifacts
CREATE OR REPLACE FUNCTION perf_guard_analysis_artifact_immutable()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Historical performance intelligence artifacts are immutable (table=%, id=%); create a new analysis version instead.', TG_TABLE_NAME, OLD.id;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_perf_analysis_evidence_immutable ON perf_analysis_evidence;
CREATE TRIGGER trg_perf_analysis_evidence_immutable
  BEFORE UPDATE ON perf_analysis_evidence
  FOR EACH ROW EXECUTE FUNCTION perf_guard_analysis_artifact_immutable();

DROP TRIGGER IF EXISTS trg_perf_analysis_findings_immutable ON perf_analysis_findings;
CREATE TRIGGER trg_perf_analysis_findings_immutable
  BEFORE UPDATE ON perf_analysis_findings
  FOR EACH ROW EXECUTE FUNCTION perf_guard_analysis_artifact_immutable();

DROP TRIGGER IF EXISTS trg_perf_analysis_scores_immutable ON perf_analysis_scores;
CREATE TRIGGER trg_perf_analysis_scores_immutable
  BEFORE UPDATE ON perf_analysis_scores
  FOR EACH ROW EXECUTE FUNCTION perf_guard_analysis_artifact_immutable();

DROP TRIGGER IF EXISTS trg_perf_analysis_base_cmp_immutable ON perf_analysis_baseline_comparisons;
CREATE TRIGGER trg_perf_analysis_base_cmp_immutable
  BEFORE UPDATE ON perf_analysis_baseline_comparisons
  FOR EACH ROW EXECUTE FUNCTION perf_guard_analysis_artifact_immutable();
