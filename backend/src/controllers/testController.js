const fs = require('fs');
const path = require('path');
const config = require('../config/env');
const db = require('../db/pool');
const { metricsCollector } = require('../middleware/metrics');
const testService = require('../services/testExecutionService');
const { isActiveState } = require('../execution/runStateMachine');
const { recordAuditEvent, queryAuditEvents } = require('../middleware/adminAuth');

// Load shared analysis & reporting modules (supports both local dev and Docker mount)
// eslint-disable-next-line import/no-dynamic-require, global-require
const { analyzePerformance, normalizeRequirements } = require(path.join(config.jmeter.analysisDir, 'analyzer'));
// eslint-disable-next-line import/no-dynamic-require, global-require
const { generateReportsWithNarrative } = require(path.join(config.jmeter.analysisDir, 'reportGenerator'));
// eslint-disable-next-line import/no-dynamic-require, global-require
const { generateNarrative, loadLlmConfig } = require(path.join(config.jmeter.analysisDir, 'narrative'));
const { ValidationError } = require('../utils/errors');

/**
 * Shared by analysis and report endpoints. Validates optional `requirements` (JSON array),
 * resolves the optional `baseline` run for regression checks, and validates `baselineTolerancePct`.
 */
async function resolveAnalysisOptions(query = {}, run) {
  let requirements;
  try {
    requirements = normalizeRequirements(query.requirements);
  } catch (err) {
    throw new ValidationError(err.message);
  }

  const baselineId = query.baseline ? String(query.baseline).trim() : '';
  const baselineRun =
    baselineId && baselineId !== run.runId ? await testService.getRunByIdAsync(baselineId) : null;

  let baselineTolerancePct;
  if (query.baselineTolerancePct !== undefined && query.baselineTolerancePct !== '') {
    baselineTolerancePct = Number(query.baselineTolerancePct);
    if (!Number.isFinite(baselineTolerancePct) || baselineTolerancePct < 0 || baselineTolerancePct > 100) {
      throw new ValidationError('baselineTolerancePct must be a number between 0 and 100');
    }
  }

  return { requirements, baselineRun, baselineTolerancePct };
}

function buildCurrentInfraSnapshot() {
  const snap = metricsCollector.getSnapshot();
  const dbMetrics = db.getDbMetrics();
  return {
    telemetryScope: 'live-system',
    capturedDuringRun: false,
    capturedAt: new Date().toISOString(),
    cpuPercent: snap.process.cpu.percent,
    memoryUsedPercent: snap.process.memory.systemUsedPercent,
    rssMb: snap.process.memory.rssMb,
    heapUsedMb: snap.process.memory.heapUsedMb,
    dbAvgQueryMs: dbMetrics.queries.avgQueryMs,
    dbP95QueryMs: dbMetrics.queries.p95QueryMs,
    dbPoolTotalCount: dbMetrics.pool.totalCount,
    dbPoolIdleCount: dbMetrics.pool.idleCount,
    dbPoolWaitingCount: dbMetrics.pool.waitingCount,
  };
}

/**
 * Historical telemetry isolation:
 * - Completed/historical runs ONLY use telemetry recorded for that specific run (`run.infraSnapshot`).
 * - Current live system metrics are NEVER attached to completed/failed/cancelled historical runs.
 * - Live system metrics are only attached while a run is actively executing (`QUEUED`/`STARTING`/`RUNNING`/`STOPPING`).
 */
function resolveRunInfraSnapshot(run, query = {}) {
  if (query.includeInfra === 'false') {
    return { infraSnapshot: null, telemetryScope: 'excluded' };
  }
  if (run?.infraSnapshot && typeof run.infraSnapshot === 'object') {
    return {
      infraSnapshot: {
        telemetryScope: 'run-scoped',
        capturedDuringRun: true,
        ...run.infraSnapshot,
      },
      telemetryScope: 'run-scoped',
    };
  }
  if (run && isActiveState(run.status)) {
    return {
      infraSnapshot: buildCurrentInfraSnapshot(),
      telemetryScope: 'live-system',
    };
  }
  return { infraSnapshot: null, telemetryScope: 'unavailable' };
}

function extractThresholdsFromQuery(query = {}) {
  return {
    p95ResponseTimeMs: query.p95Ms ?? query.p95ResponseTimeMs,
    p99ResponseTimeMs: query.p99Ms ?? query.p99ResponseTimeMs,
    avgResponseTimeMs: query.avgMs ?? query.avgResponseTimeMs,
    errorRatePct: query.errorRatePct,
    cpuWarningPct: query.cpuPct ?? query.cpuWarningPct,
    memoryWarningPct: query.memoryPct ?? query.memoryWarningPct,
    dbQueryP95Ms: query.dbQueryP95Ms,
  };
}

function listScenarios(req, res) {
  res.status(200).json({ data: testService.SCENARIO_CATALOG });
}

async function listRuns(req, res, next) {
  try {
    const runs = await testService.listRunsAsync();
    const active = testService.getActiveStatus();
    res.status(200).json({
      active: active.active,
      activeRun: active.run,
      total: runs.length,
      data: runs,
    });
  } catch (err) {
    next(err);
  }
}

async function getRunById(req, res, next) {
  try {
    const run = await testService.getRunByIdAsync(req.params.runId);
    res.status(200).json({ data: run });
  } catch (err) {
    next(err);
  }
}

async function compareRuns(req, res, next) {
  try {
    const comparison = await testService.compareRunsAsync(req.query.baseline, req.query.candidate);
    res.status(200).json({ data: comparison });
  } catch (err) {
    next(err);
  }
}

async function analyzeRun(req, res, next) {
  try {
    const run = await testService.getRunByIdAsync(req.params.runId);
    const { infraSnapshot, telemetryScope } = resolveRunInfraSnapshot(run, req.query);
    const thresholds = extractThresholdsFromQuery(req.query);
    const options = await resolveAnalysisOptions(req.query, run);
    const analysis = analyzePerformance({ run, infraSnapshot, thresholds, ...options });
    const narrative = await generateNarrative({ analysis, run, llmConfig: loadLlmConfig(process.env) });

    res.status(200).json({
      data: {
        runId: run.runId,
        scenario: run.scenario,
        telemetryScope,
        infraSnapshot,
        ...analysis,
        narrative,
      },
    });
  } catch (err) {
    next(err);
  }
}

async function exportRunReport(req, res, next) {
  try {
    const run = await testService.getRunByIdAsync(req.params.runId);
    const format = String(req.query.format || 'html').toLowerCase();
    if (!['html', 'json', 'csv'].includes(format)) {
      return res.status(400).json({
        error: 'ValidationError',
        message: 'format must be one of: html, json, csv',
      });
    }

    let comparison = null;
    if (req.query.baseline && req.query.baseline !== run.runId) {
      comparison = await testService.compareRunsAsync(req.query.baseline, run.runId);
    }

    const { infraSnapshot } = resolveRunInfraSnapshot(run, req.query);
    const thresholds = extractThresholdsFromQuery(req.query);
    const options = await resolveAnalysisOptions(req.query, run);
    const outDir = path.join(config.jmeter.reportsDir, run.runId);
    const generated = await generateReportsWithNarrative({
      run,
      infraSnapshot,
      thresholds,
      comparison,
      outputDir: outDir,
      ...options,
      llmConfig: loadLlmConfig(process.env),
    });

    const isDownload = req.query.download === '1' || req.query.download === 'true';
    const fileStem = comparison
      ? `pedp-comparison-${comparison.baseline.runId}-vs-${run.runId}`
      : `pedp-report-${run.runId}`;

    if (format === 'json') {
      if (isDownload) {
        res.setHeader('Content-Disposition', `attachment; filename="${fileStem}.json"`);
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.status(200).send(generated.json);
    }

    if (format === 'csv') {
      res.setHeader('Content-Disposition', `attachment; filename="${fileStem}.csv"`);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      return res.status(200).send(generated.csv);
    }

    // HTML report
    res.removeHeader('Content-Security-Policy');
    if (isDownload) {
      res.setHeader('Content-Disposition', `attachment; filename="${fileStem}.html"`);
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(generated.html);
  } catch (err) {
    return next(err);
  }
}

async function startRun(req, res, next) {
  try {
    const run = await testService.startManagedRunAsync(req.body);
    recordAuditEvent({
      action: 'START_TEST_RUN',
      entityType: 'run',
      entityId: run.runId,
      ip: req.ip,
      correlationId: req.headers['x-correlation-id'] || null,
      outcome: 'started',
      details: {
        runId: run.runId,
        scenario: run.scenario,
        appId: run.appId,
        users: run.config.users,
        duration: run.config.duration,
        queuePosition: run.queuePosition ?? null,
      },
    });
    res.status(202).json({ data: run });
  } catch (err) {
    next(err);
  }
}

async function stopRun(req, res, next) {
  try {
    const run = await testService.stopManagedRunAsync(req.params.runId);
    recordAuditEvent({
      action: 'STOP_TEST_RUN',
      entityType: 'run',
      entityId: run.runId,
      ip: req.ip,
      correlationId: req.headers['x-correlation-id'] || null,
      outcome: 'cancelled',
      details: { runId: run.runId },
    });
    res.status(200).json({ data: run });
  } catch (err) {
    next(err);
  }
}

async function getAuditEntries(req, res, next) {
  try {
    const result = await queryAuditEvents({
      entityType: req.query.entityType || null,
      entityId: req.query.entityId || null,
      action: req.query.action || null,
      limit: req.query.limit || 100,
      offset: req.query.offset || 0,
    });
    res.status(200).json({ total: result.total, source: result.source, data: result.data });
  } catch (err) {
    next(err);
  }
}

function serveHtmlReport(req, res, next) {
  try {
    const { runId } = req.params;
    testService.assertValidRunId(runId);

    const reportRoot = path.resolve(testService.getResultsDir(), runId, 'html-report');
    const relPath = req.params[0] || 'index.html';
    const targetPath = path.resolve(reportRoot, relPath);

    if (!targetPath.startsWith(reportRoot + path.sep) && targetPath !== reportRoot) {
      return res.status(403).json({ error: 'Forbidden', message: 'Invalid report asset path' });
    }
    if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
      return res.status(404).json({ error: 'NotFound', message: 'HTML report file not found' });
    }

    res.removeHeader('Content-Security-Policy');
    return res.sendFile(targetPath);
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  listScenarios,
  listRuns,
  getRunById,
  compareRuns,
  analyzeRun,
  exportRunReport,
  startRun,
  stopRun,
  getAuditEntries,
  serveHtmlReport,
};
