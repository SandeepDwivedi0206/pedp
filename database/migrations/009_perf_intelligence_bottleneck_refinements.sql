-- =============================================================================
-- Migration 009: PEDP P6 Epistemological Bottleneck Classification Refinement
--
-- Strictly additive migration preserving all P1-P6 tables and existing data.
-- Extends `perf_analysis_evidence.classification` to explicitly distinguish:
--   - observed_fact
--   - correlation
--   - possible_bottleneck
--   - probable_bottleneck
--   - confirmed_bottleneck
-- =============================================================================

ALTER TABLE perf_analysis_evidence
  DROP CONSTRAINT IF EXISTS chk_perf_evidence_class;

ALTER TABLE perf_analysis_evidence
  ADD CONSTRAINT chk_perf_evidence_class
    CHECK (classification IN (
      'observed_fact',
      'correlation',
      'possible_bottleneck',
      'probable_bottleneck',
      'confirmed_bottleneck'
    ));
