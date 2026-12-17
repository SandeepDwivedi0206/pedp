const express = require('express');
const testRunController = require('../controllers/testRunController');

const router = express.Router();

router.get('/', testRunController.listTestRuns);
router.get('/compare', testRunController.compareTestRuns);
router.get('/:runId', testRunController.getTestRun);
router.get('/:runId/export', testRunController.exportTestRun);
router.get('/:runId/html-report', (req, res) => {
  res.redirect(`/api/test-runs/${encodeURIComponent(req.params.runId)}/html-report/index.html`);
});
router.get('/:runId/html-report/*', testRunController.serveHtmlReport);

module.exports = router;
