/**
 * PEDP P6 — Performance Intelligence REST Controller
 *
 * Exposes all endpoints under `/api/intelligence`:
 *   GET  /capabilities
 *   GET  /runs/:runId
 *   POST /runs/:runId/analyze
 *   GET  /runs/:runId/findings
 *   GET  /runs/:runId/hypotheses
 *   GET  /runs/:runId/recommendations
 *   GET  /runs/:runId/score
 *   GET  /runs/:runId/baseline-comparison
 *   GET  /applications/:applicationId/trends
 *   GET  /applications/:applicationId/regressions
 *   GET  /analysis/:analysisId
 *   GET  /analysis/:analysisId/report
 */

const intelligenceService = require('../intelligence/intelligenceService');
const { NotFoundError } = require('../utils/errors');

function getCapabilities(req, res) {
  res.json({ data: intelligenceService.getCapabilities() });
}

async function getRunIntelligence(req, res, next) {
  try {
    const version = req.query.version ? Number(req.query.version) : null;
    const analysis = await intelligenceService.getLatestAnalysisForRun(req.params.runId, { version });
    const versions = await intelligenceService.listAnalysisVersionsForRun(req.params.runId);
    if (!analysis) {
      return res.json({
        data: null,
        versions: [],
        available: false,
        message: `No intelligence analysis recorded yet for run '${req.params.runId}'. Trigger POST /api/intelligence/runs/${req.params.runId}/analyze.`,
      });
    }
    return res.json({
      data: analysis,
      versions: versions.map((v) => ({
        id: v.id,
        analysisUid: v.analysisUid,
        analysisVersion: v.analysisVersion,
        status: v.status,
        verdict: v.verdict,
        overallScore: v.overallScore,
        aiStatus: v.aiStatus,
        createdAt: v.createdAt,
      })),
      available: true,
    });
  } catch (err) {
    return next(err);
  }
}

async function triggerRunAnalysis(req, res, next) {
  try {
    const body = req.body || {};
    const result = await intelligenceService.analyzeRun(req.params.runId, {
      baselineRunId: body.baselineRunId || null,
      allowIncompatibleOverride: Boolean(body.allowIncompatibleOverride),
      slaProfileKey: body.slaProfileKey || null,
      enableAi: body.enableAi !== undefined ? Boolean(body.enableAi) : null,
      forceNewVersion: Boolean(body.forceNewVersion),
      thresholdOverrides: body.thresholdOverrides && typeof body.thresholdOverrides === 'object' ? body.thresholdOverrides : {},
      weightsOverride: body.weightsOverride && typeof body.weightsOverride === 'object' ? body.weightsOverride : {},
      triggeredBy: req.adminActor || 'dashboard-admin',
      ip: req.ip || '',
    });
    return res.status(result.idempotentHit ? 200 : 201).json({
      data: result,
      idempotentHit: Boolean(result.idempotentHit),
    });
  } catch (err) {
    return next(err);
  }
}

async function getRunFindings(req, res, next) {
  try {
    const analysis = await intelligenceService.getLatestAnalysisForRun(req.params.runId);
    if (!analysis) return res.json({ data: [], available: false });
    let findings = analysis.findings || [];
    if (req.query.type) findings = findings.filter((f) => f.findingType === req.query.type);
    if (req.query.severity) findings = findings.filter((f) => f.severity === req.query.severity);
    return res.json({
      data: findings,
      evidence: analysis.evidence || [],
      analysisUid: analysis.analysisUid,
      available: true,
    });
  } catch (err) {
    return next(err);
  }
}

async function getRunHypotheses(req, res, next) {
  try {
    const analysis = await intelligenceService.getLatestAnalysisForRun(req.params.runId);
    if (!analysis) return res.json({ data: [], available: false });
    return res.json({
      data: analysis.hypotheses || [],
      aiStatus: analysis.aiStatus,
      aiFallbackReason: analysis.aiFallbackReason,
      analysisUid: analysis.analysisUid,
      available: true,
    });
  } catch (err) {
    return next(err);
  }
}

async function getRunRecommendations(req, res, next) {
  try {
    const analysis = await intelligenceService.getLatestAnalysisForRun(req.params.runId);
    if (!analysis) return res.json({ data: [], available: false });
    return res.json({
      data: analysis.recommendations || [],
      analysisUid: analysis.analysisUid,
      available: true,
    });
  } catch (err) {
    return next(err);
  }
}

async function getRunScore(req, res, next) {
  try {
    const analysis = await intelligenceService.getLatestAnalysisForRun(req.params.runId);
    if (!analysis) return res.json({ data: null, available: false });
    return res.json({
      data: analysis.scorecard,
      verdict: analysis.verdict,
      analysisUid: analysis.analysisUid,
      available: true,
    });
  } catch (err) {
    return next(err);
  }
}

async function getRunBaselineComparison(req, res, next) {
  try {
    const analysis = await intelligenceService.getLatestAnalysisForRun(req.params.runId);
    if (!analysis) return res.json({ data: null, available: false });
    return res.json({
      data: analysis.baselineComparison,
      analysisUid: analysis.analysisUid,
      available: true,
    });
  } catch (err) {
    return next(err);
  }
}

async function getApplicationTrends(req, res, next) {
  try {
    const trends = await intelligenceService.getApplicationTrends(req.params.applicationId, {
      environmentId: req.query.environmentId || null,
      scenario: req.query.scenario || null,
      limit: req.query.limit ? Number(req.query.limit) : 30,
    });
    return res.json({ data: trends });
  } catch (err) {
    return next(err);
  }
}

async function getApplicationRegressions(req, res, next) {
  try {
    const list = await intelligenceService.listApplicationRegressions(req.params.applicationId, {
      environmentId: req.query.environmentId || null,
      severity: req.query.severity || null,
      limit: req.query.limit ? Number(req.query.limit) : 50,
    });
    return res.json({ data: list });
  } catch (err) {
    return next(err);
  }
}

async function getAnalysisById(req, res, next) {
  try {
    const analysis = await intelligenceService.getAnalysisByIdOrUid(req.params.analysisId);
    if (!analysis) throw new NotFoundError(`Analysis '${req.params.analysisId}' not found`);
    return res.json({ data: analysis });
  } catch (err) {
    return next(err);
  }
}

async function getAnalysisReport(req, res, next) {
  try {
    const format = String(req.query.format || 'json').toLowerCase();
    const report = await intelligenceService.generateAnalysisReport(req.params.analysisId, { format });
    if (!report) throw new NotFoundError(`Analysis '${req.params.analysisId}' not found`);
    res.setHeader('Content-Type', report.contentType);
    if (format === 'html' || format === 'markdown' || format === 'md') {
      return res.send(report.content);
    }
    return res.json({ data: report.content });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getCapabilities,
  getRunIntelligence,
  triggerRunAnalysis,
  getRunFindings,
  getRunHypotheses,
  getRunRecommendations,
  getRunScore,
  getRunBaselineComparison,
  getApplicationTrends,
  getApplicationRegressions,
  getAnalysisById,
  getAnalysisReport,
};
