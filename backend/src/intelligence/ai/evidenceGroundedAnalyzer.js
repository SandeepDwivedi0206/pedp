/**
 * PEDP P6 — Evidence-Grounded AI Analyzer
 *
 * Runs strictly AFTER deterministic analysis completes.
 * Builds a minimal sanitized context (no credentials, cookies, tokens, payloads, or raw DB rows),
 * invokes the configured AI provider, validates schema + evidence citations, and ALWAYS
 * falls back cleanly if AI is disabled, unreachable, rate-limited, or produces invalid output.
 */

const { createAiProvider } = require('./aiProviderRegistry');
const { buildRcaPrompts } = require('./promptTemplates');
const { validateAiResponseSchema } = require('./aiResponseValidator');
const { validateAndGroundHypotheses } = require('./hypothesisValidator');
const { redactSecrets } = require('../intelligenceErrors');
const { sanitizeUntrustedText } = require('../intelligencePolicy');

function buildMinimizedAiContext({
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
}) {
  return {
    runMetadata: {
      runId: run.runId,
      applicationId: run.appId || run.applicationId,
      environmentId: run.environmentId,
      scenario: run.scenario,
      elapsedSeconds: run.elapsedSeconds,
      status: run.status,
    },
    measuredKpis: run.summary
      ? {
          totalRequests: run.summary.totalRequests ?? null,
          avgResponseTimeMs: run.summary.avgResponseTimeMs ?? null,
          p90ResponseTimeMs: run.summary.p90ResponseTimeMs ?? null,
          p95ResponseTimeMs: run.summary.p95ResponseTimeMs ?? null,
          p99ResponseTimeMs: run.summary.p99ResponseTimeMs ?? null,
          throughputRps: run.summary.throughputRps ?? null,
          errorRatePct: run.summary.errorRatePct ?? null,
        }
      : null,
    baselineComparison: baselineComparison
      ? {
          baselineRunId: baselineComparison.baselineRunId,
          compatibilityStatus: baselineComparison.compatibility?.status,
          limitations: (baselineComparison.limitations || []).slice(0, 5),
        }
      : null,
    slaStatus: slaImpact?.status || 'not_configured',
    scorecard: scorecard
      ? {
          overallScore: scorecard.overallScore,
          grade: scorecard.grade,
          unavailableComponents: scorecard.unavailableComponents,
        }
      : null,
    findings: [...regressionFindings, ...anomalyFindings, ...bottleneckFindings].slice(0, 20).map((f) => ({
      findingUid: f.findingUid,
      type: f.findingType,
      severity: f.severity,
      title: sanitizeUntrustedText(f.title, 200),
      metricName: f.metricName,
      observedValue: f.observedValue,
      baselineValue: f.baselineValue,
      evidenceRefs: f.evidenceRefs || [],
    })),
    evidenceCatalog: (evidenceCatalog || []).slice(0, 35).map((e) => ({
      evidenceUid: e.evidenceUid,
      domain: e.domain,
      classification: e.classification,
      metricName: e.metricName,
      observedValue: e.observedValue,
      baselineValue: e.baselineValue,
      unit: e.unit,
      correlationLevel: e.correlationLevel,
      summary: sanitizeUntrustedText(e.summaryText, 240),
    })),
    deterministicRecommendations: (recommendations || []).slice(0, 10).map((r) => ({
      recommendationUid: r.recommendationUid,
      title: sanitizeUntrustedText(r.title, 180),
      priority: r.priority,
    })),
    missingDataIndicators: dataCoverage?.missingDomains || [],
  };
}

async function runEvidenceGroundedAiAnalysis({
  aiConfig = {},
  aiProviderInstance = null,
  fetchImpl = null,
  contextPayload,
  evidenceCatalog = [],
  recommendations = [],
} = {}) {
  const enabled = Boolean(aiConfig.aiEnabled || aiProviderInstance);
  if (!enabled) {
    return {
      aiStatus: 'skipped',
      provider: null,
      model: null,
      fallbackReason: 'AI analysis not enabled; deterministic intelligence results are authoritative.',
      executiveInterpretation: null,
      aiHypotheses: [],
      rejectedHypotheses: [],
      recommendationRefinements: new Map(),
      sanitizedContext: contextPayload,
    };
  }

  let provider = aiProviderInstance;
  if (!provider) {
    try {
      provider = createAiProvider(aiConfig.aiProvider || 'openai_compatible', {
        baseUrl: aiConfig.aiBaseUrl,
        model: aiConfig.aiModel,
        apiKey: aiConfig.aiApiKey,
        timeoutMs: aiConfig.aiTimeoutMs,
        allowedHosts: aiConfig.aiAllowedHosts,
        fetchImpl,
      });
    } catch (err) {
      return {
        aiStatus: 'fallback',
        provider: aiConfig.aiProvider || null,
        model: aiConfig.aiModel || null,
        fallbackReason: redactSecrets(`AI provider initialization failed: ${err.message}`),
        executiveInterpretation: null,
        aiHypotheses: [],
        rejectedHypotheses: [],
        recommendationRefinements: new Map(),
        sanitizedContext: contextPayload,
      };
    }
  }

  if (!provider.isConfigured()) {
    return {
      aiStatus: 'skipped',
      provider: provider.providerName,
      model: provider.model || null,
      fallbackReason: 'AI provider credentials/model not configured; deterministic analysis completed without AI.',
      executiveInterpretation: null,
      aiHypotheses: [],
      rejectedHypotheses: [],
      recommendationRefinements: new Map(),
      sanitizedContext: contextPayload,
    };
  }

  const { systemPrompt, userPrompt } = buildRcaPrompts(contextPayload);

  try {
    const completion = await provider.completeJson({
      systemPrompt,
      userPrompt,
      maxTokens: aiConfig.aiMaxTokens || 1400,
      timeoutMs: aiConfig.aiTimeoutMs || 20000,
    });

    const parsed = validateAiResponseSchema(completion.rawText);
    const grounded = validateAndGroundHypotheses(parsed, evidenceCatalog, recommendations);

    if (!grounded.ok && grounded.rejectedHypotheses.length > 0) {
      return {
        aiStatus: 'rejected_validation',
        provider: completion.provider,
        model: completion.model,
        fallbackReason: `All AI hypotheses failed evidence grounding validation: ${grounded.validationIssues.join('; ')}`,
        executiveInterpretation: null,
        aiHypotheses: [],
        rejectedHypotheses: grounded.rejectedHypotheses,
        recommendationRefinements: new Map(),
        sanitizedContext: contextPayload,
      };
    }

    return {
      aiStatus: 'completed',
      provider: completion.provider,
      model: completion.model,
      fallbackReason:
        grounded.rejectedHypotheses.length > 0
          ? `Partial AI validation: ${grounded.rejectedHypotheses.length} unsupported hypothesis(es) dropped.`
          : null,
      executiveInterpretation: grounded.executiveInterpretation,
      aiHypotheses: grounded.acceptedHypotheses,
      rejectedHypotheses: grounded.rejectedHypotheses,
      recommendationRefinements: grounded.acceptedRefinements,
      sanitizedContext: contextPayload,
    };
  } catch (err) {
    const isValidation = err?.code === 'AI_RESPONSE_VALIDATION_ERROR';
    return {
      aiStatus: isValidation ? 'rejected_validation' : 'fallback',
      provider: provider.providerName,
      model: provider.model || null,
      fallbackReason: redactSecrets(err.message || 'AI provider failed; fell back to deterministic analysis'),
      executiveInterpretation: null,
      aiHypotheses: [],
      rejectedHypotheses: [],
      recommendationRefinements: new Map(),
      sanitizedContext: contextPayload,
    };
  }
}

module.exports = {
  buildMinimizedAiContext,
  runEvidenceGroundedAiAnalysis,
};
