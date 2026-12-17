/**
 * PEDP P6 — Unified Performance Intelligence Facade Service
 *
 * Single cohesive entry point consumed by Express controllers, server lifecycle,
 * and non-blocking post-run completion hooks from testExecutionService.js.
 */

const { getIntelligenceConfig, ALGORITHM_VERSION, CONFIG_VERSION, SCORING_FORMULA_VERSION } = require('./intelligencePolicy');
const { listAiProviderTypes } = require('./ai/aiProviderRegistry');
const { analyzeRun, executeIntelligencePipeline } = require('./analysisOrchestrator');
const evidenceRepository = require('./evidenceRepository');
const reportService = require('./intelligenceReportService');
const runQueueRepository = require('../persistence/runQueueRepository');
const { isDbPersistenceEnabled } = require('../persistence/persistenceState');

async function initializeIntelligenceOnStartup({ pool = null } = {}) {
  const reconciled = await evidenceRepository.reconcileInterruptedAnalyses({ pool });
  return { reconciledAnalyses: reconciled };
}

/**
 * Non-blocking post-completion hook called by testExecutionService.js.
 * NEVER throws into or affects JMeter run execution status.
 */
function onRunCompleted(runRecord, options = {}) {
  if (!isDbPersistenceEnabled()) return;
  const cfg = getIntelligenceConfig();
  if (!cfg.autoAnalyzeOnComplete) return;
  if (!runRecord || runRecord.status !== 'COMPLETED' || !runRecord.summary) return;

  Promise.resolve()
    .then(async () => {
      await analyzeRun(runRecord.runId, {
        triggeredBy: 'lifecycle_auto',
        ...options,
      });
    })
    .catch((err) => {
      console.warn(`[pedp-intelligence] Post-run auto-analysis skipped for ${runRecord.runId}: ${err.message}`);
    });
}

async function generateAnalysisReport(analysisIdOrUid, { format = 'json', pool = null } = {}) {
  const analysis = await evidenceRepository.getAnalysisByIdOrUid(analysisIdOrUid, { pool });
  if (!analysis) return null;
  const run = await runQueueRepository.getRunById(analysis.runId, { pool }).catch(() => null);
  const model = reportService.buildIntelligenceReportModel({ analysis, run });
  const fmt = String(format || 'json').toLowerCase();
  if (fmt === 'html') {
    return { format: 'html', contentType: 'text/html; charset=utf-8', content: reportService.renderIntelligenceReportHtml(model), model };
  }
  if (fmt === 'markdown' || fmt === 'md') {
    return { format: 'markdown', contentType: 'text/markdown; charset=utf-8', content: reportService.renderIntelligenceReportMarkdown(model), model };
  }
  return { format: 'json', contentType: 'application/json; charset=utf-8', content: model, model };
}

function getCapabilities() {
  const cfg = getIntelligenceConfig();
  return {
    algorithmVersion: ALGORITHM_VERSION,
    configVersion: CONFIG_VERSION,
    scoringFormulaVersion: SCORING_FORMULA_VERSION,
    aiProviders: listAiProviderTypes(),
    aiConfigured: Boolean(cfg.aiEnabled && cfg.aiBaseUrl && cfg.aiModel),
    aiProvider: cfg.aiProvider,
    autoAnalyzeOnComplete: cfg.autoAnalyzeOnComplete,
  };
}

module.exports = {
  getCapabilities,
  initializeIntelligenceOnStartup,
  onRunCompleted,
  analyzeRun,
  executeIntelligencePipeline,
  getLatestAnalysisForRun: evidenceRepository.getLatestAnalysisForRun,
  listAnalysisVersionsForRun: evidenceRepository.listAnalysisVersionsForRun,
  getAnalysisByIdOrUid: evidenceRepository.getAnalysisByIdOrUid,
  getApplicationTrends: evidenceRepository.getApplicationTrends,
  listApplicationRegressions: evidenceRepository.listApplicationRegressions,
  generateAnalysisReport,
};
