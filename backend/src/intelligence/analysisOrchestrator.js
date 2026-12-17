/**
 * PEDP P6 — Durable Performance Intelligence Analysis Orchestrator
 *
 * State machine:
 *   QUEUED -> COLLECTING_CONTEXT -> RUNNING_DETERMINISTIC_ANALYSIS
 *   -> RUNNING_AI_ANALYSIS -> COMPLETED | PARTIAL | FAILED
 *
 * Guarantees:
 *   - Runs independently of JMeter execution (never modifies perf_runs status).
 *   - Idempotent for the same (runId, configHash) unless `forceNewVersion: true`.
 *   - Duplicate concurrent job prevention via PostgreSQL `uq_perf_analysis_active_claim`.
 *   - AI failures NEVER fail deterministic analysis.
 */

const crypto = require('crypto');
const {
  ANALYSIS_STATES,
  ALGORITHM_VERSION,
  CONFIG_VERSION,
  FINDING_SEVERITIES,
  getIntelligenceConfig,
  buildEffectiveThresholds,
} = require('./intelligencePolicy');
const { IntelligenceValidationError } = require('./intelligenceErrors');
const { buildAnalysisContext } = require('./analysisContextBuilder');
const { buildBaselineComparison } = require('./baselineAnalysisService');
const { runRegressionDetectors } = require('./regressionDetectionService');
const { detectAnomalies } = require('./anomalyDetectionService');
const { analyzeCrossDomainBottlenecks } = require('./bottleneckAnalysisService');
const { evaluateSlaImpact } = require('./slaImpactService');
const { computePerformanceScore } = require('./performanceScoringService');
const { buildDeterministicRecommendations } = require('./recommendationService');
const { synthesizeRootCauseAnalysis } = require('./rootCauseAnalysisService');
const evidenceRepository = require('./evidenceRepository');

function computeConfigHash({
  runId,
  baselineRunId = null,
  allowIncompatibleOverride = false,
  slaProfileKey = null,
  enableAi = false,
  thresholdOverrides = {},
}) {
  const payload = JSON.stringify({
    runId,
    baselineRunId: baselineRunId || null,
    allowIncompatibleOverride: Boolean(allowIncompatibleOverride),
    slaProfileKey: slaProfileKey || null,
    enableAi: Boolean(enableAi),
    thresholdOverrides,
    algorithmVersion: ALGORITHM_VERSION,
    configVersion: CONFIG_VERSION,
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function createEvidenceCollector() {
  const items = [];
  const registerEvidence = (ev) => {
    const uid = `EVID-${String(items.length + 1).padStart(3, '0')}`;
    items.push({
      evidenceUid: uid,
      domain: ev.domain || 'jmeter',
      evidenceType: ev.evidenceType || 'measured_metric',
      classification: ev.classification || 'observed_fact',
      metricName: ev.metricName || 'unknown',
      endpointName: ev.endpointName || null,
      observedValue: ev.observedValue ?? null,
      baselineValue: ev.baselineValue ?? null,
      unit: ev.unit || null,
      observationWindow: ev.observationWindow || {},
      sourceProvider: ev.sourceProvider || 'jmeter',
      correlationLevel: ev.correlationLevel || 'exact',
      dataAvailability: ev.dataAvailability || 'available',
      traceReferences: ev.traceReferences || [],
      summaryText: ev.summaryText || '',
      details: ev.details || {},
    });
    return uid;
  };
  return { items, registerEvidence };
}

function deriveDeterministicVerdict({ run, findings, slaImpact }) {
  if (!run?.summary) return 'INCOMPLETE';
  const hasCritical = findings.some((f) => f.severity === FINDING_SEVERITIES.CRITICAL);
  const hasMajor = findings.some((f) => f.severity === FINDING_SEVERITIES.MAJOR);
  const hasWarning = findings.some((f) => f.severity === FINDING_SEVERITIES.WARNING);
  if (hasCritical || slaImpact?.status === 'violated') return 'FAIL';
  if (hasMajor || hasWarning || slaImpact?.status === 'warning') return 'WARN';
  return 'PASS';
}

function buildDeterministicHeadline({ run, verdict, scorecard, baselineComparison, findings, slaImpact }) {
  const regCount = findings.filter((f) => f.findingType === 'regression').length;
  const anomCount = findings.filter((f) => f.findingType === 'anomaly').length;
  const p95 = run?.summary?.p95ResponseTimeMs;
  const err = run?.summary?.errorRatePct;
  const parts = [
    `Deterministic verdict is ${verdict} (Score: ${scorecard?.overallScore ?? 'N/A'}/100, Grade ${scorecard?.grade || 'N/A'}) for run ${run.runId}.`,
  ];
  if (p95 !== undefined && err !== undefined) {
    parts.push(`Measured P95=${p95} ms, Error Rate=${err}%, Throughput=${run?.summary?.throughputRps ?? 'N/A'} req/s.`);
  }
  if (baselineComparison?.baselineRunId) {
    parts.push(
      `Compared against baseline ${baselineComparison.baselineRunId} (${baselineComparison.compatibility?.status}): ${regCount} regression(s) and ${anomCount} anomaly finding(s).`
    );
  } else {
    parts.push(`No historical baseline was available (${regCount} absolute finding(s), ${anomCount} anomaly finding(s)).`);
  }
  if (slaImpact?.status && slaImpact.status !== 'not_configured') {
    parts.push(`SLA compliance status: ${slaImpact.status}.`);
  }
  return parts.join(' ');
}

/**
 * Pure in-memory deterministic + optional AI execution (also reusable by unit tests & CI gate).
 */
async function executeIntelligencePipeline({
  context,
  allowIncompatibleOverride = false,
  thresholdOverrides = {},
  weightsOverride = {},
  aiConfig = {},
  aiProviderInstance = null,
  fetchImpl = null,
}) {
  const { run, baselineRun, baselineRecord, baselineSelectionSource, slaProfile, telemetry, baselineTelemetry, traces, observationWindow, dataCoverage } = context;

  const { items: evidenceList, registerEvidence } = createEvidenceCollector();
  const thresholds = buildEffectiveThresholds({ slaProfile, overrides: thresholdOverrides });

  // 1. Baseline Compatibility & Statistical Comparison
  const baselineComparison = buildBaselineComparison({
    currentRun: run,
    baselineRun,
    baselineRecord,
    selectionSource: baselineSelectionSource,
    currentTelemetry: telemetry,
    baselineTelemetry,
    allowIncompatibleOverride,
  });

  // 2. Automated Regression Detectors
  const regressionFindings = runRegressionDetectors({
    run,
    baselineComparison,
    telemetry,
    thresholds,
    observationWindow,
    registerEvidence,
  });

  // 3. Statistical Anomaly Detection
  const { findings: anomalyFindings, metadata: anomalyMetadata } = detectAnomalies({
    run,
    telemetry,
    observationWindow,
    registerEvidence,
  });

  // 4. Cross-Domain Bottleneck Analysis & Deterministic Hypotheses
  const {
    bottleneckFindings,
    deterministicHypotheses,
    evidenceChains,
    traceSummary,
  } = analyzeCrossDomainBottlenecks({
    run,
    regressionFindings,
    anomalyFindings,
    telemetry,
    traces,
    observationWindow,
    registerEvidence,
  });

  // 5. SLA / SLO Impact Evaluation
  const slaImpact = evaluateSlaImpact({
    run,
    slaProfile,
    telemetry,
    baselineRun,
    observationWindow,
    registerEvidence,
  });

  const allFindings = [
    ...regressionFindings,
    ...anomalyFindings,
    ...bottleneckFindings,
    ...(slaImpact.slaFindings || []),
  ];

  // 6. Transparent Deterministic Performance Scorecard
  const scorecard = computePerformanceScore({
    run,
    baselineComparison,
    anomalyMetadata,
    slaImpact,
    telemetry,
    thresholds,
    weightsOverride,
  });

  // 7. Evidence-Backed Deterministic Recommendations
  const deterministicRecommendations = buildDeterministicRecommendations({
    findings: allFindings,
    baselineComparison,
    traceSummary,
    telemetry,
  });

  // 8. Deterministic Verdict (AI can NEVER change this verdict)
  const verdict = deriveDeterministicVerdict({ run, findings: allFindings, slaImpact });

  // 9. Optional Evidence-Grounded AI Interpretation & RCA
  const {
    hypotheses,
    recommendations,
    aiOutcome,
    sanitizedContext,
  } = await synthesizeRootCauseAnalysis({
    run,
    baselineComparison,
    regressionFindings,
    anomalyFindings,
    bottleneckFindings,
    deterministicHypotheses,
    slaImpact,
    scorecard,
    evidenceCatalog: evidenceList,
    recommendations: deterministicRecommendations,
    dataCoverage,
    aiConfig,
    aiProviderInstance,
    fetchImpl,
  });

  const headline = buildDeterministicHeadline({
    run,
    verdict,
    scorecard,
    baselineComparison,
    findings: allFindings,
    slaImpact,
  });

  // AI failure / rejection does NOT fail deterministic analysis -> status stays COMPLETED (or PARTIAL if telemetry missing + AI fallback)
  const status =
    aiOutcome.aiStatus === 'fallback' || aiOutcome.aiStatus === 'rejected_validation'
      ? ANALYSIS_STATES.PARTIAL
      : ANALYSIS_STATES.COMPLETED;

  return {
    status,
    verdict,
    baselineComparison,
    evidenceList,
    findings: allFindings,
    hypotheses,
    recommendations,
    scorecard,
    slaImpact,
    dataCoverage,
    aiOutcome,
    sanitizedContext,
    summary: {
      headline,
      aiExecutiveInterpretation: aiOutcome.executiveInterpretation || null,
      scenario: run.scenario,
      applicationName: run.applicationName,
      target: run.target,
      runStatus: run.status,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      elapsedSeconds: run.elapsedSeconds,
      workloadKey: run.workloadKey || null,
      workloadVersion: run.workloadVersion ?? null,
      journeyKey: run.journeyKey || null,
      journeyVersion: run.journeyVersion ?? null,
      workloadConfig: run.config || {},
      kpis: run.summary || {},
      evidenceChains,
      anomalyMetadata,
      traceSummary,
    },
  };
}

/**
 * Durable orchestrated analysis execution with PostgreSQL persistence.
 */
async function analyzeRun(
  runId,
  {
    baselineRunId = null,
    allowIncompatibleOverride = false,
    slaProfileKey = null,
    enableAi = null,
    forceNewVersion = false,
    thresholdOverrides = {},
    weightsOverride = {},
    aiConfigOverrides = {},
    aiProviderInstance = null,
    fetchImpl = null,
    triggeredBy = 'system',
    ip = '',
    pool = null,
  } = {}
) {
  if (!runId) throw new IntelligenceValidationError('runId is required for intelligence analysis');

  const resolvedAiConfig = getIntelligenceConfig({
    ...aiConfigOverrides,
    ...(enableAi !== null && enableAi !== undefined ? { aiEnabled: Boolean(enableAi) } : {}),
  });

  const configHash = computeConfigHash({
    runId,
    baselineRunId,
    allowIncompatibleOverride,
    slaProfileKey,
    enableAi: resolvedAiConfig.aiEnabled || Boolean(aiProviderInstance),
    thresholdOverrides,
  });

  // Idempotency: return existing completed analysis for identical (runId, configHash) unless forced
  if (!forceNewVersion) {
    const existing = await evidenceRepository.findCompletedByConfigHash({ runId, configHash, pool });
    if (existing) {
      const hydrated = await evidenceRepository.getAnalysisByIdOrUid(existing.id, { pool });
      return { ...hydrated, idempotentHit: true };
    }
  }

  // Peek context run metadata before claiming so invalid runId fails fast cleanly
  const context = await buildAnalysisContext({
    runId,
    baselineRunId,
    slaProfileKey,
    pool,
  });
  if (!context || !context.run) {
    throw new IntelligenceValidationError(`Performance run '${runId}' not found`);
  }

  const claimed = await evidenceRepository.claimAnalysisRun(
    {
      runId: context.run.runId,
      applicationId: context.run.appId,
      environmentId: context.run.environmentId,
      configHash,
      aiEnabled: resolvedAiConfig.aiEnabled || Boolean(aiProviderInstance),
      triggeredBy,
    },
    { pool }
  );

  try {
    await evidenceRepository.updateAnalysisState(claimed.id, ANALYSIS_STATES.COLLECTING_CONTEXT, { pool });
    await evidenceRepository.updateAnalysisState(claimed.id, ANALYSIS_STATES.RUNNING_DETERMINISTIC_ANALYSIS, { pool });

    if (resolvedAiConfig.aiEnabled || aiProviderInstance) {
      await evidenceRepository.updateAnalysisState(claimed.id, ANALYSIS_STATES.RUNNING_AI_ANALYSIS, { pool });
    }

    const result = await executeIntelligencePipeline({
      context,
      allowIncompatibleOverride,
      thresholdOverrides,
      weightsOverride,
      aiConfig: resolvedAiConfig,
      aiProviderInstance,
      fetchImpl,
    });

    await evidenceRepository.persistAnalysisOutcome(
      claimed.id,
      {
        runId: context.run.runId,
        applicationId: context.run.appId,
        environmentId: context.run.environmentId,
        ...result,
        actor: triggeredBy,
        ip,
      },
      { pool }
    );

    const hydrated = await evidenceRepository.getAnalysisByIdOrUid(claimed.id, { pool });
    return { ...hydrated, idempotentHit: false };
  } catch (err) {
    await evidenceRepository.markAnalysisFailed(claimed.id, err.message, { pool }).catch(() => {});
    throw err;
  }
}

module.exports = {
  computeConfigHash,
  executeIntelligencePipeline,
  analyzeRun,
};
