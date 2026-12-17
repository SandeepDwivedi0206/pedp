const testRunService = require('../services/testRunService');

function listTestRuns(req, res, next) {
  try {
    const scenario = req.query.scenario ? String(req.query.scenario).trim() : undefined;
    const runs = testRunService.listTestRuns({ scenario });
    res.status(200).json({
      dataSource: 'measured-jmeter-jtl',
      count: runs.length,
      runs,
    });
  } catch (err) {
    next(err);
  }
}

function getTestRun(req, res, next) {
  try {
    const run = testRunService.getTestRunById(req.params.runId);
    res.status(200).json(run);
  } catch (err) {
    next(err);
  }
}

function compareTestRuns(req, res, next) {
  try {
    const baselineId = req.query.baseline ? String(req.query.baseline).trim() : '';
    const candidateId = req.query.candidate ? String(req.query.candidate).trim() : '';
    const comparison = testRunService.compareTestRuns(baselineId, candidateId);
    res.status(200).json(comparison);
  } catch (err) {
    next(err);
  }
}

function exportTestRun(req, res, next) {
  try {
    const run = testRunService.getTestRunById(req.params.runId);
    const format = String(req.query.format || 'json').toLowerCase();

    if (format === 'csv') {
      const csv = testRunService.buildRunCsvExport(run);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${run.runId}-summary.csv"`);
      return res.status(200).send(csv);
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${run.runId}-summary.json"`);
    return res.status(200).send(JSON.stringify(run, null, 2));
  } catch (err) {
    next(err);
  }
}

function serveHtmlReport(req, res, next) {
  try {
    const relativePath = req.params[0] || 'index.html';
    const filePath = testRunService.resolveReportFilePath(req.params.runId, relativePath);
    // JMeter's generated HTML dashboard uses inline scripts & Flot styles
    res.removeHeader('Content-Security-Policy');
    res.sendFile(filePath);
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listTestRuns,
  getTestRun,
  compareTestRuns,
  exportTestRun,
  serveHtmlReport,
};
