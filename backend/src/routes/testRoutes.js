const express = require('express');
const testController = require('../controllers/testController');
const { requireAdminToken, createManagementRateLimiter } = require('../middleware/adminAuth');

const router = express.Router();
const mgmtLimiter = createManagementRateLimiter();

router.get('/scenarios', testController.listScenarios);
router.get('/runs', testController.listRuns);
router.get('/compare', testController.compareRuns);
router.get('/runs/:runId', testController.getRunById);
router.get('/runs/:runId/analysis', testController.analyzeRun);
router.get('/runs/:runId/report', testController.exportRunReport);
router.get('/runs/:runId/html-report', testController.serveHtmlReport);
router.get('/runs/:runId/html-report/*', testController.serveHtmlReport);

// Protected management & execution endpoints (require X-PEDP-Admin-Token + rate limit)
router.post('/runs', mgmtLimiter, requireAdminToken, testController.startRun);
router.post('/runs/:runId/stop', mgmtLimiter, requireAdminToken, testController.stopRun);
router.get('/audit', mgmtLimiter, requireAdminToken, testController.getAuditEntries);

module.exports = router;
