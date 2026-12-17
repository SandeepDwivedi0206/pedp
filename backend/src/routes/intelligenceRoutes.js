const express = require('express');
const intelligenceController = require('../controllers/intelligenceController');
const { requireAdminToken, createManagementRateLimiter } = require('../middleware/adminAuth');

const router = express.Router();
const mgmtLimiter = createManagementRateLimiter();

// Capabilities
router.get('/capabilities', intelligenceController.getCapabilities);

// Run-Level Performance Intelligence
router.get('/runs/:runId', intelligenceController.getRunIntelligence);
router.post('/runs/:runId/analyze', mgmtLimiter, requireAdminToken, intelligenceController.triggerRunAnalysis);
router.get('/runs/:runId/findings', intelligenceController.getRunFindings);
router.get('/runs/:runId/hypotheses', intelligenceController.getRunHypotheses);
router.get('/runs/:runId/recommendations', intelligenceController.getRunRecommendations);
router.get('/runs/:runId/score', intelligenceController.getRunScore);
router.get('/runs/:runId/baseline-comparison', intelligenceController.getRunBaselineComparison);

// Historical Application Trends & Regressions
router.get('/applications/:applicationId/trends', intelligenceController.getApplicationTrends);
router.get('/applications/:applicationId/regressions', intelligenceController.getApplicationRegressions);

// Specific Analysis Version & Executive Report Export (JSON / HTML / Markdown)
router.get('/analysis/:analysisId', intelligenceController.getAnalysisById);
router.get('/analysis/:analysisId/report', intelligenceController.getAnalysisReport);

module.exports = router;
