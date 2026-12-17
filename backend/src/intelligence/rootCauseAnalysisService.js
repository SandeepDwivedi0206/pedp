/**
 * PEDP P6 — Root Cause Analysis Coordinator
 *
 * Combines deterministic cross-domain hypotheses with optional evidence-grounded
 * AI-assisted hypotheses while preserving strict separation of:
 *   - Verified Facts vs. Hypotheses
 *   - Statistical Evidence Confidence vs. AI Advisory Confidence
 */

const {
  buildMinimizedAiContext,
  runEvidenceGroundedAiAnalysis,
} = require('./ai/evidenceGroundedAnalyzer');

async function synthesizeRootCauseAnalysis({
  run,
  baselineComparison,
  regressionFindings,
  anomalyFindings,
  bottleneckFindings,
  deterministicHypotheses = [],
  slaImpact,
  scorecard,
  evidenceCatalog,
  recommendations,
  dataCoverage,
  aiConfig = {},
  aiProviderInstance = null,
  fetchImpl = null,
} = {}) {
  const sanitizedContext = buildMinimizedAiContext({
    run,
    baselineComparison,
    regressionFindings,
    anomalyFindings,
    bottleneckFindings,
    slaImpact,
    scorecard,
    evidenceCatalog,
    recommendations,
    dataCoverage,
  });

  const aiOutcome = await runEvidenceGroundedAiAnalysis({
    aiConfig,
    aiProviderInstance,
    fetchImpl,
    contextPayload: sanitizedContext,
    evidenceCatalog,
    recommendations,
  });

  // Deterministic hypotheses always remain preserved; AI-assisted hypotheses are appended with explicit `source: 'ai_assisted'` and `confidenceType: 'ai_advisory'`
  const mergedHypotheses = [
    ...deterministicHypotheses.map((h, i) => ({
      ...h,
      source: 'deterministic',
      confidenceType: 'statistical_evidence',
      rankOrder: i + 1,
    })),
    ...(aiOutcome.aiHypotheses || []).map((h, i) => ({
      ...h,
      source: 'ai_assisted',
      confidenceType: 'ai_advisory',
      rankOrder: deterministicHypotheses.length + i + 1,
    })),
  ];

  // Apply optional AI wording refinements strictly to existing deterministic recommendations
  const refinements = aiOutcome.recommendationRefinements || new Map();
  const mergedRecommendations = (recommendations || []).map((rec) => {
    if (refinements.has(rec.recommendationUid)) {
      return {
        ...rec,
        source: 'ai_worded',
        description: refinements.get(rec.recommendationUid),
      };
    }
    return rec;
  });

  return {
    hypotheses: mergedHypotheses,
    recommendations: mergedRecommendations,
    aiOutcome,
    sanitizedContext,
  };
}

module.exports = { synthesizeRootCauseAnalysis };
