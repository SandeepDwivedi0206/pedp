/**
 * PEDP P6 — PostgreSQL Evidence & Performance Intelligence Repository
 *
 * Manages durable versioned storage across all 7 P6 tables:
 *   - perf_analysis_runs (with active-claim unique guard for idempotency)
 *   - perf_analysis_baseline_comparisons
 *   - perf_analysis_evidence
 *   - perf_analysis_findings
 *   - perf_analysis_hypotheses
 *   - perf_analysis_recommendations
 *   - perf_analysis_scores
 *
 * Guarantees transactional writes, restart recovery, historical immutability,
 * and sanitized P3 audit logging.
 */

const crypto = require('crypto');
const db = require('../db/pool');
const { recordAuditEventAsync } = require('../persistence/auditRepository');
const { getWorkerId } = require('../persistence/persistenceState');
const { AnalysisConflictError, redactSecrets } = require('./intelligenceErrors');
const { ANALYSIS_STATES, ALGORITHM_VERSION, CONFIG_VERSION } = require('./intelligencePolicy');

function runTxWithPool(pool, fn) {
  if (!pool) return db.withTransaction(fn);
  return (async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  })();
}

function iso(v) {
  return v instanceof Date ? v.toISOString() : v || null;
}

function mapAnalysisRun(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    analysisUid: row.analysis_uid,
    runId: row.run_id,
    applicationId: row.application_id,
    environmentId: row.environment_id,
    baselineRunId: row.baseline_run_id,
    analysisVersion: Number(row.analysis_version),
    configVersion: row.config_version,
    algorithmVersion: row.algorithm_version,
    configHash: row.config_hash,
    status: row.status,
    verdict: row.verdict,
    overallScore: row.overall_score !== null ? Number(row.overall_score) : null,
    scoreGrade: row.score_grade || 'N/A',
    regressionCount: Number(row.regression_count || 0),
    criticalFindingCount: Number(row.critical_finding_count || 0),
    anomalyCount: Number(row.anomaly_count || 0),
    slaStatus: row.sla_status,
    aiEnabled: Boolean(row.ai_enabled),
    aiStatus: row.ai_status,
    aiProvider: row.ai_provider || null,
    aiModel: row.ai_model || null,
    aiFallbackReason: row.ai_fallback_reason || null,
    dataCoverage: row.data_coverage_json || {},
    slaImpact: row.sla_impact_json || {},
    summary: row.summary_json || {},
    stateHistory: Array.isArray(row.state_history_json) ? row.state_history_json : [],
    errorMessage: row.error_message || null,
    workerId: row.worker_id || null,
    triggeredBy: row.triggered_by,
    startedAt: iso(row.started_at),
    completedAt: iso(row.completed_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapEvidenceRow(row) {
  return {
    id: Number(row.id),
    analysisRunId: Number(row.analysis_run_id),
    runId: row.run_id,
    evidenceUid: row.evidence_uid,
    domain: row.domain,
    evidenceType: row.evidence_type,
    classification: row.classification,
    metricName: row.metric_name,
    endpointName: row.endpoint_name || null,
    observedValue: row.observed_value !== null ? Number(row.observed_value) : null,
    baselineValue: row.baseline_value !== null ? Number(row.baseline_value) : null,
    unit: row.unit || null,
    observationWindow: row.observation_window_json || {},
    sourceProvider: row.source_provider,
    correlationLevel: row.correlation_level,
    dataAvailability: row.data_availability,
    traceReferences: row.trace_references_json || [],
    summaryText: row.summary_text,
    details: row.details_json || {},
    createdAt: iso(row.created_at),
  };
}

function mapFindingRow(row) {
  return {
    id: Number(row.id),
    analysisRunId: Number(row.analysis_run_id),
    runId: row.run_id,
    applicationId: row.application_id,
    environmentId: row.environment_id,
    findingUid: row.finding_uid,
    findingType: row.finding_type,
    detectorName: row.detector_name,
    algorithmVersion: row.algorithm_version,
    category: row.category,
    severity: row.severity,
    title: row.title,
    description: row.description,
    metricName: row.metric_name,
    endpointName: row.endpoint_name || null,
    baselineValue: row.baseline_value !== null ? Number(row.baseline_value) : null,
    observedValue: row.observed_value !== null ? Number(row.observed_value) : null,
    absoluteDelta: row.absolute_delta !== null ? Number(row.absolute_delta) : null,
    percentageDelta: row.percentage_delta !== null ? Number(row.percentage_delta) : null,
    thresholdValue: row.threshold_value !== null ? Number(row.threshold_value) : null,
    unit: row.unit || null,
    observationWindow: row.observation_window_json || {},
    evidenceRefs: row.evidence_refs_json || [],
    dataCoverage: row.data_coverage,
    confidenceLevel: row.confidence_level,
    details: row.details_json || {},
    createdAt: iso(row.created_at),
  };
}

function mapHypothesisRow(row) {
  return {
    id: Number(row.id),
    analysisRunId: Number(row.analysis_run_id),
    runId: row.run_id,
    hypothesisUid: row.hypothesis_uid,
    source: row.source,
    rankOrder: Number(row.rank_order),
    title: row.title,
    description: row.description,
    suspectedComponent: row.suspected_component,
    supportingEvidence: row.supporting_evidence_refs_json || [],
    contradictingEvidence: row.contradicting_evidence_refs_json || [],
    confidenceLevel: row.confidence_level,
    confidenceType: row.confidence_type,
    alternativeExplanations: row.alternative_explanations_json || [],
    recommendedInvestigation: row.recommended_investigation_json || [],
    dataLimitations: row.data_limitations_json || [],
    validationStatus: row.validation_status,
    createdAt: iso(row.created_at),
  };
}

function mapRecommendationRow(row) {
  return {
    id: Number(row.id),
    analysisRunId: Number(row.analysis_run_id),
    runId: row.run_id,
    recommendationUid: row.recommendation_uid,
    source: row.source,
    title: row.title,
    description: row.description,
    reason: row.reason,
    supportingEvidence: row.supporting_evidence_refs_json || [],
    expectedImpactArea: row.expected_impact_area,
    priority: row.priority,
    confidence: row.confidence,
    validationExperiment: row.validation_experiment,
    createdAt: iso(row.created_at),
  };
}

function mapScoreRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    analysisRunId: Number(row.analysis_run_id),
    runId: row.run_id,
    overallScore: row.overall_score !== null ? Number(row.overall_score) : null,
    grade: row.grade,
    scoringFormulaVersion: row.scoring_formula_version,
    weights: row.weights_json || {},
    componentScores: row.component_scores_json || {},
    metricContributions: row.metric_contributions_json || [],
    unavailableComponents: row.unavailable_components_json || [],
    dataCompletenessPct: Number(row.data_completeness_pct || 0),
    createdAt: iso(row.created_at),
  };
}

function mapBaselineComparisonRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    analysisRunId: Number(row.analysis_run_id),
    runId: row.run_id,
    baselineRunId: row.baseline_run_id,
    baselineId: row.baseline_id ? Number(row.baseline_id) : null,
    selectionSource: row.selection_source,
    compatibility: {
      status: row.compatibility_status,
      comparable: ['compatible', 'partially_compatible', 'incompatible_override'].includes(row.compatibility_status),
      overrideApplied: Boolean(row.override_applied),
      overrideWarning: row.override_warning || null,
      checks: row.compatibility_checks_json || [],
    },
    metricDeltas: row.metric_deltas_json || {},
    endpointDeltas: row.endpoint_deltas_json || [],
    statisticalSummary: row.statistical_summary_json || {},
    limitations: row.limitations_json || [],
    createdAt: iso(row.created_at),
  };
}

async function findCompletedByConfigHash({ runId, configHash, pool = null }) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const res = await queryFn(
    `SELECT * FROM perf_analysis_runs
     WHERE run_id = $1 AND config_hash = $2 AND status IN ('COMPLETED', 'PARTIAL')
     ORDER BY analysis_version DESC, id DESC
     LIMIT 1`,
    [runId, configHash]
  );
  return mapAnalysisRun(res.rows[0] || null);
}

/**
 * Atomically claims a new versioned analysis run in PostgreSQL.
 * Enforces `uq_perf_analysis_active_claim` to prevent duplicate concurrent analysis jobs.
 */
async function claimAnalysisRun(
  {
    runId,
    applicationId,
    environmentId = null,
    configHash,
    aiEnabled = false,
    triggeredBy = 'system',
    workerId = getWorkerId(),
  },
  { pool = null } = {}
) {
  try {
    return await runTxWithPool(pool, async (client) => {
      const verRes = await client.query(
        `SELECT COALESCE(MAX(analysis_version), 0)::int AS max_ver FROM perf_analysis_runs WHERE run_id = $1`,
        [runId]
      );
      const nextVer = (verRes.rows[0]?.max_ver || 0) + 1;
      const analysisUid = `anl-${runId}-v${nextVer}-${crypto.randomBytes(4).toString('hex')}`.slice(0, 128);
      const initialHistory = [{ state: ANALYSIS_STATES.QUEUED, at: new Date().toISOString() }];

      const ins = await client.query(
        `INSERT INTO perf_analysis_runs (
           analysis_uid, run_id, application_id, environment_id,
           analysis_version, config_version, algorithm_version, config_hash,
           status, ai_enabled, state_history_json, worker_id, triggered_by, started_at
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,NOW())
         RETURNING *`,
        [
          analysisUid,
          runId,
          applicationId,
          environmentId,
          nextVer,
          CONFIG_VERSION,
          ALGORITHM_VERSION,
          configHash,
          ANALYSIS_STATES.QUEUED,
          Boolean(aiEnabled),
          JSON.stringify(initialHistory),
          workerId,
          triggeredBy,
        ]
      );
      return mapAnalysisRun(ins.rows[0]);
    });
  } catch (err) {
    if (err.code === '23505' && String(err.constraint || '').includes('uq_perf_analysis_active_claim')) {
      throw new AnalysisConflictError(
        `An active intelligence analysis job is already running for run '${runId}' with the same configuration`
      );
    }
    throw err;
  }
}

async function updateAnalysisState(analysisId, newState, { note = null, pool = null } = {}) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const entry = JSON.stringify([{ state: newState, at: new Date().toISOString(), ...(note ? { note } : {}) }]);
  const res = await queryFn(
    `UPDATE perf_analysis_runs
     SET status = $2,
         state_history_json = state_history_json || $3::jsonb,
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [analysisId, newState, entry]
  );
  return mapAnalysisRun(res.rows[0] || null);
}

async function persistAnalysisOutcome(
  analysisId,
  {
    runId,
    applicationId,
    environmentId = null,
    status = ANALYSIS_STATES.COMPLETED,
    verdict = 'PASS',
    baselineComparison = null,
    evidenceList = [],
    findings = [],
    hypotheses = [],
    recommendations = [],
    scorecard = null,
    slaImpact = {},
    dataCoverage = {},
    summary = {},
    aiOutcome = {},
    sanitizedContext = {},
    errorMessage = null,
    actor = 'system',
    ip = '',
  },
  { pool = null } = {}
) {
  const updatedRun = await runTxWithPool(pool, async (client) => {
    // 1. Baseline comparison
    if (baselineComparison) {
      await client.query(
        `INSERT INTO perf_analysis_baseline_comparisons (
           analysis_run_id, run_id, baseline_run_id, baseline_id,
           selection_source, compatibility_status, override_applied, override_warning,
           compatibility_checks_json, metric_deltas_json, endpoint_deltas_json,
           statistical_summary_json, limitations_json
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb,$13::jsonb)`,
        [
          analysisId,
          runId,
          baselineComparison.baselineRunId || null,
          baselineComparison.baselineId || null,
          baselineComparison.selectionSource || 'none',
          baselineComparison.compatibility?.status || 'unavailable',
          Boolean(baselineComparison.compatibility?.overrideApplied),
          baselineComparison.compatibility?.overrideWarning || null,
          JSON.stringify(baselineComparison.compatibility?.checks || []),
          JSON.stringify(baselineComparison.metricDeltas || {}),
          JSON.stringify(baselineComparison.endpointDeltas || []),
          JSON.stringify(baselineComparison.statisticalSummary || {}),
          JSON.stringify(baselineComparison.limitations || []),
        ]
      );
    }

    // 2. Evidence
    for (const ev of evidenceList) {
      await client.query(
        `INSERT INTO perf_analysis_evidence (
           analysis_run_id, run_id, evidence_uid, domain, evidence_type, classification,
           metric_name, endpoint_name, observed_value, baseline_value, unit,
           observation_window_json, source_provider, correlation_level, data_availability,
           trace_references_json, summary_text, details_json
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16::jsonb,$17,$18::jsonb)`,
        [
          analysisId,
          runId,
          ev.evidenceUid,
          ev.domain,
          ev.evidenceType,
          ev.classification || 'observed_fact',
          ev.metricName,
          ev.endpointName || null,
          ev.observedValue ?? null,
          ev.baselineValue ?? null,
          ev.unit || null,
          JSON.stringify(ev.observationWindow || {}),
          ev.sourceProvider || 'jmeter',
          ev.correlationLevel || 'exact',
          ev.dataAvailability || 'available',
          JSON.stringify(ev.traceReferences || []),
          ev.summaryText || '',
          JSON.stringify(ev.details || {}),
        ]
      );
    }

    // 3. Findings
    for (const f of findings) {
      await client.query(
        `INSERT INTO perf_analysis_findings (
           analysis_run_id, run_id, application_id, environment_id,
           finding_uid, finding_type, detector_name, algorithm_version,
           category, severity, title, description, metric_name, endpoint_name,
           baseline_value, observed_value, absolute_delta, percentage_delta, threshold_value, unit,
           observation_window_json, evidence_refs_json, data_coverage, confidence_level, details_json
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb,$22::jsonb,$23,$24,$25::jsonb)`,
        [
          analysisId,
          runId,
          applicationId,
          environmentId,
          f.findingUid,
          f.findingType,
          f.detectorName,
          f.algorithmVersion || ALGORITHM_VERSION,
          f.category,
          f.severity,
          f.title,
          f.description,
          f.metricName,
          f.endpointName || null,
          f.baselineValue ?? null,
          f.observedValue ?? null,
          f.absoluteDelta ?? null,
          f.percentageDelta ?? null,
          f.thresholdValue ?? null,
          f.unit || null,
          JSON.stringify(f.observationWindow || {}),
          JSON.stringify(f.evidenceRefs || []),
          f.dataCoverage || 'available',
          f.confidenceLevel || 'medium',
          JSON.stringify(f.details || {}),
        ]
      );
    }

    // 4. Hypotheses
    for (let i = 0; i < hypotheses.length; i += 1) {
      const h = hypotheses[i];
      await client.query(
        `INSERT INTO perf_analysis_hypotheses (
           analysis_run_id, run_id, hypothesis_uid, source, rank_order,
           title, description, suspected_component,
           supporting_evidence_refs_json, contradicting_evidence_refs_json,
           confidence_level, confidence_type, alternative_explanations_json,
           recommended_investigation_json, data_limitations_json, validation_status
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13::jsonb,$14::jsonb,$15::jsonb,$16)`,
        [
          analysisId,
          runId,
          h.hypothesisUid,
          h.source || 'deterministic',
          h.rankOrder ?? i + 1,
          h.title,
          h.description,
          h.suspectedComponent,
          JSON.stringify(h.supportingEvidence || []),
          JSON.stringify(h.contradictingEvidence || []),
          h.confidenceLevel || 'medium',
          h.confidenceType || 'statistical_evidence',
          JSON.stringify(h.alternativeExplanations || []),
          JSON.stringify(h.recommendedInvestigation || []),
          JSON.stringify(h.dataLimitations || []),
          h.validationStatus || 'verified',
        ]
      );
    }

    // 5. Recommendations
    for (const rec of recommendations) {
      await client.query(
        `INSERT INTO perf_analysis_recommendations (
           analysis_run_id, run_id, recommendation_uid, source,
           title, description, reason, supporting_evidence_refs_json,
           expected_impact_area, priority, confidence, validation_experiment
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12)`,
        [
          analysisId,
          runId,
          rec.recommendationUid,
          rec.source || 'deterministic',
          rec.title,
          rec.description,
          rec.reason,
          JSON.stringify(rec.supportingEvidence || []),
          rec.expectedImpactArea,
          rec.priority || 'medium',
          rec.confidence || 'medium',
          rec.validationExperiment || '',
        ]
      );
    }

    // 6. Score
    if (scorecard) {
      await client.query(
        `INSERT INTO perf_analysis_scores (
           analysis_run_id, run_id, overall_score, grade, scoring_formula_version,
           weights_json, component_scores_json, metric_contributions_json,
           unavailable_components_json, data_completeness_pct
         )
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9::jsonb,$10)`,
        [
          analysisId,
          runId,
          scorecard.overallScore ?? null,
          scorecard.grade || 'N/A',
          scorecard.scoringFormulaVersion || 'score-1.0.0',
          JSON.stringify(scorecard.weights || {}),
          JSON.stringify(scorecard.componentScores || {}),
          JSON.stringify(scorecard.metricContributions || []),
          JSON.stringify(scorecard.unavailableComponents || []),
          scorecard.dataCompletenessPct ?? 0,
        ]
      );
    }

    const regressionCount = findings.filter((f) => f.findingType === 'regression').length;
    const criticalFindingCount = findings.filter((f) => f.severity === 'critical').length;
    const anomalyCount = findings.filter((f) => f.findingType === 'anomaly').length;
    const finalHistory = JSON.stringify([{ state: status, at: new Date().toISOString() }]);

    const upd = await client.query(
      `UPDATE perf_analysis_runs
       SET status = $2,
           verdict = $3,
           baseline_run_id = $4,
           overall_score = $5,
           score_grade = $6,
           regression_count = $7,
           critical_finding_count = $8,
           anomaly_count = $9,
           sla_status = $10,
           ai_status = $11,
           ai_provider = $12,
           ai_model = $13,
           ai_fallback_reason = $14,
           data_coverage_json = $15::jsonb,
           sla_impact_json = $16::jsonb,
           summary_json = $17::jsonb,
           sanitized_context_json = $18::jsonb,
           state_history_json = state_history_json || $19::jsonb,
           error_message = $20,
           completed_at = NOW(),
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        analysisId,
        status,
        verdict,
        baselineComparison?.baselineRunId || null,
        scorecard?.overallScore ?? null,
        scorecard?.grade || 'N/A',
        regressionCount,
        criticalFindingCount,
        anomalyCount,
        slaImpact?.status || 'not_configured',
        aiOutcome?.aiStatus || 'skipped',
        aiOutcome?.provider || null,
        aiOutcome?.model || null,
        aiOutcome?.fallbackReason ? redactSecrets(aiOutcome.fallbackReason) : null,
        JSON.stringify(dataCoverage || {}),
        JSON.stringify(slaImpact || {}),
        JSON.stringify(summary || {}),
        JSON.stringify(sanitizedContext || {}),
        finalHistory,
        errorMessage ? redactSecrets(errorMessage) : null,
      ]
    );
    return mapAnalysisRun(upd.rows[0]);
  });

  await recordAuditEventAsync({
    action: 'INTELLIGENCE_ANALYSIS_COMPLETED',
    actor,
    entityType: 'analysis_run',
    entityId: updatedRun.analysisUid,
    outcome: updatedRun.status.toLowerCase(),
    ip,
    metadata: {
      runId,
      applicationId,
      analysisVersion: updatedRun.analysisVersion,
      verdict: updatedRun.verdict,
      overallScore: updatedRun.overallScore,
      regressionCount: updatedRun.regressionCount,
      aiStatus: updatedRun.aiStatus,
    },
    pool,
  });

  return updatedRun;
}

async function markAnalysisFailed(analysisId, errorMessage, { pool = null } = {}) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const safeErr = redactSecrets(errorMessage || 'Analysis execution failed');
  const hist = JSON.stringify([{ state: ANALYSIS_STATES.FAILED, at: new Date().toISOString(), error: safeErr }]);
  const res = await queryFn(
    `UPDATE perf_analysis_runs
     SET status = 'FAILED',
         verdict = 'INCOMPLETE',
         error_message = $2,
         state_history_json = state_history_json || $3::jsonb,
         completed_at = NOW(),
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [analysisId, safeErr, hist]
  );
  return mapAnalysisRun(res.rows[0] || null);
}

async function reconcileInterruptedAnalyses({ pool = null } = {}) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const hist = JSON.stringify([
    { state: ANALYSIS_STATES.FAILED, at: new Date().toISOString(), note: 'Reconciled interrupted analysis after process restart' },
  ]);
  const res = await queryFn(
    `UPDATE perf_analysis_runs
     SET status = 'FAILED',
         verdict = 'INCOMPLETE',
         error_message = 'Analysis interrupted by backend restart; safe to retry via POST /api/intelligence/runs/:runId/analyze',
         state_history_json = state_history_json || $1::jsonb,
         completed_at = NOW(),
         updated_at = NOW()
     WHERE status IN ('QUEUED', 'COLLECTING_CONTEXT', 'RUNNING_DETERMINISTIC_ANALYSIS', 'RUNNING_AI_ANALYSIS')
     RETURNING analysis_uid, run_id`,
    [hist]
  );
  return res.rows;
}

async function getAnalysisByIdOrUid(idOrUid, { pool = null } = {}) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const isNum = /^\d+$/.test(String(idOrUid));
  const res = await queryFn(
    isNum
      ? `SELECT * FROM perf_analysis_runs WHERE id = $1 LIMIT 1`
      : `SELECT * FROM perf_analysis_runs WHERE analysis_uid = $1 LIMIT 1`,
    [isNum ? Number(idOrUid) : String(idOrUid)]
  );
  const run = mapAnalysisRun(res.rows[0] || null);
  if (!run) return null;
  return hydrateAnalysis(run, { pool });
}

async function getLatestAnalysisForRun(runId, { version = null, pool = null } = {}) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const res = version
    ? await queryFn(
        `SELECT * FROM perf_analysis_runs WHERE run_id = $1 AND analysis_version = $2 LIMIT 1`,
        [runId, Number(version)]
      )
    : await queryFn(
        `SELECT * FROM perf_analysis_runs WHERE run_id = $1 ORDER BY analysis_version DESC, id DESC LIMIT 1`,
        [runId]
      );
  const run = mapAnalysisRun(res.rows[0] || null);
  if (!run) return null;
  return hydrateAnalysis(run, { pool });
}

async function listAnalysisVersionsForRun(runId, { pool = null } = {}) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const res = await queryFn(
    `SELECT * FROM perf_analysis_runs WHERE run_id = $1 ORDER BY analysis_version DESC, id DESC`,
    [runId]
  );
  return res.rows.map(mapAnalysisRun);
}

async function hydrateAnalysis(analysisRun, { pool = null } = {}) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const [baseRes, evRes, fRes, hRes, rRes, sRes] = await Promise.all([
    queryFn(`SELECT * FROM perf_analysis_baseline_comparisons WHERE analysis_run_id = $1 LIMIT 1`, [analysisRun.id]),
    queryFn(`SELECT * FROM perf_analysis_evidence WHERE analysis_run_id = $1 ORDER BY id ASC`, [analysisRun.id]),
    queryFn(`SELECT * FROM perf_analysis_findings WHERE analysis_run_id = $1 ORDER BY id ASC`, [analysisRun.id]),
    queryFn(`SELECT * FROM perf_analysis_hypotheses WHERE analysis_run_id = $1 ORDER BY rank_order ASC, id ASC`, [analysisRun.id]),
    queryFn(`SELECT * FROM perf_analysis_recommendations WHERE analysis_run_id = $1 ORDER BY id ASC`, [analysisRun.id]),
    queryFn(`SELECT * FROM perf_analysis_scores WHERE analysis_run_id = $1 LIMIT 1`, [analysisRun.id]),
  ]);

  return {
    ...analysisRun,
    baselineComparison: mapBaselineComparisonRow(baseRes.rows[0] || null),
    evidence: evRes.rows.map(mapEvidenceRow),
    findings: fRes.rows.map(mapFindingRow),
    hypotheses: hRes.rows.map(mapHypothesisRow),
    recommendations: rRes.rows.map(mapRecommendationRow),
    scorecard: mapScoreRow(sRes.rows[0] || null),
  };
}

async function getApplicationTrends(applicationId, { environmentId = null, scenario = null, limit = 30, pool = null } = {}) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const vals = [applicationId];
  const conds = [`r.application_id = $1`, `r.status = 'COMPLETED'`, `r.summary_json IS NOT NULL`];
  if (environmentId) {
    vals.push(environmentId);
    conds.push(`r.environment_id = $${vals.length}`);
  }
  if (scenario) {
    vals.push(scenario);
    conds.push(`r.scenario = $${vals.length}`);
  }
  vals.push(Math.max(1, Math.min(100, Number(limit) || 30)));

  const res = await queryFn(
    `SELECT
       r.run_id, r.application_id, r.environment_id, r.scenario, r.test_type,
       r.workload_key, r.workload_version, r.journey_key, r.journey_version,
       r.started_at, r.completed_at, r.elapsed_seconds, r.summary_json,
       a.analysis_uid, a.verdict, a.overall_score, a.score_grade,
       a.regression_count, a.critical_finding_count, a.anomaly_count, a.sla_status
     FROM perf_runs r
     LEFT JOIN LATERAL (
       SELECT * FROM perf_analysis_runs ar
       WHERE ar.run_id = r.run_id AND ar.status IN ('COMPLETED', 'PARTIAL')
       ORDER BY ar.analysis_version DESC, ar.id DESC
       LIMIT 1
     ) a ON TRUE
     WHERE ${conds.join(' AND ')}
     ORDER BY COALESCE(r.completed_at, r.created_at) DESC
     LIMIT $${vals.length}`,
    vals
  );

  const runs = res.rows
    .map((row) => ({
      runId: row.run_id,
      applicationId: row.application_id,
      environmentId: row.environment_id,
      scenario: row.scenario,
      workloadKey: row.workload_key || null,
      workloadVersion: row.workload_version !== null ? Number(row.workload_version) : null,
      journeyKey: row.journey_key || null,
      journeyVersion: row.journey_version !== null ? Number(row.journey_version) : null,
      timestampUtc: iso(row.completed_at || row.started_at),
      elapsedSeconds: Number(row.elapsed_seconds || 0),
      p95ResponseTimeMs: row.summary_json?.p95ResponseTimeMs ?? null,
      p99ResponseTimeMs: row.summary_json?.p99ResponseTimeMs ?? null,
      avgResponseTimeMs: row.summary_json?.avgResponseTimeMs ?? null,
      throughputRps: row.summary_json?.throughputRps ?? null,
      errorRatePct: row.summary_json?.errorRatePct ?? null,
      analysisUid: row.analysis_uid || null,
      verdict: row.verdict || null,
      overallScore: row.overall_score !== null && row.overall_score !== undefined ? Number(row.overall_score) : null,
      scoreGrade: row.score_grade || null,
      regressionCount: Number(row.regression_count || 0),
      criticalFindingCount: Number(row.critical_finding_count || 0),
      slaStatus: row.sla_status || null,
    }))
    .reverse();

  const distinctScenarios = [...new Set(runs.map((r) => r.scenario))];
  const distinctWorkloadVersions = [...new Set(runs.map((r) => `${r.workloadKey || r.scenario}@v${r.workloadVersion ?? 0}`))];

  return {
    applicationId,
    environmentId,
    scenarioFilter: scenario,
    runCount: runs.length,
    mixedWorkloadsWarning:
      distinctScenarios.length > 1 || distinctWorkloadVersions.length > 1
        ? `Trend includes multiple scenarios/workload versions (${distinctScenarios.join(', ')}); filter by scenario before comparing raw values directly.`
        : null,
    runs,
  };
}

async function listApplicationRegressions(applicationId, { environmentId = null, severity = null, limit = 50, pool = null } = {}) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const vals = [applicationId];
  const conds = [`f.application_id = $1`, `f.finding_type = 'regression'`];
  if (environmentId) {
    vals.push(environmentId);
    conds.push(`f.environment_id = $${vals.length}`);
  }
  if (severity) {
    vals.push(severity);
    conds.push(`f.severity = $${vals.length}`);
  }
  vals.push(Math.max(1, Math.min(200, Number(limit) || 50)));

  const res = await queryFn(
    `SELECT f.*, ar.analysis_uid, ar.analysis_version
     FROM perf_analysis_findings f
     JOIN perf_analysis_runs ar ON ar.id = f.analysis_run_id
     WHERE ${conds.join(' AND ')}
     ORDER BY f.created_at DESC, f.id DESC
     LIMIT $${vals.length}`,
    vals
  );
  return res.rows.map((r) => ({
    ...mapFindingRow(r),
    analysisUid: r.analysis_uid,
    analysisVersion: Number(r.analysis_version),
  }));
}

module.exports = {
  findCompletedByConfigHash,
  claimAnalysisRun,
  updateAnalysisState,
  persistAnalysisOutcome,
  markAnalysisFailed,
  reconcileInterruptedAnalyses,
  getAnalysisByIdOrUid,
  getLatestAnalysisForRun,
  listAnalysisVersionsForRun,
  getApplicationTrends,
  listApplicationRegressions,
};
