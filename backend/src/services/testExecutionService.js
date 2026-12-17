const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config/env');
const db = require('../db/pool');
const { metricsCollector } = require('../middleware/metrics');
const { ValidationError, NotFoundError, AppError } = require('../utils/errors');
const appConfigService = require('./appConfigService');
const {
  validateTargetUrl,
  redactSensitiveText,
} = require('../security/targetPolicy');
const {
  RUN_STATES,
  normalizeRunState,
  isActiveState,
  isTerminalState,
  transitionRunState,
} = require('../execution/runStateMachine');
const { launchJMeterRun, detectOrphanedProcesses } = require('../execution/jmeterAdapter');
const observabilityService = require('../observability/observabilityService');
const intelligenceService = require('../intelligence/intelligenceService');
const { isDbPersistenceEnabled, getWorkerId } = require('../persistence/persistenceState');
const runQueueRepository = require('../persistence/runQueueRepository');
const workloadRepository = require('../persistence/workloadRepository');
const journeyRepository = require('../persistence/journeyRepository');
const datasetRepository = require('../persistence/datasetRepository');
const { recordAuditEventAsync } = require('../persistence/auditRepository');
const { buildWorkloadFromPredefinedScenario } = require('../workload/workloadDefinition');
const { assertValidWorkloadForTarget } = require('../workload/workloadValidator');
const { buildExecutionContract } = require('../workload/executionContract');
const { compileExecutionContractToJmx } = require('../workload/compiler/jmeterWorkloadCompiler');
const { buildExecutionTimeline } = require('../workload/compiler/jmeterStageCompiler');

// Shared authoritative JTL parser & normalizer (zero duplication across backend, JMeter CLI, and reports)
// eslint-disable-next-line import/no-dynamic-require, global-require
const {
  parseJtlFile,
  normalizeSummary,
  MEASUREMENT_UNITS,
} = require(path.join(config.jmeter.analysisDir, 'jtlNormalizer'));

const SAFE_RUN_ID_REGEX = /^[a-zA-Z0-9_-]{3,80}$/;

const SCENARIO_CATALOG = [
  {
    id: 'smoke',
    name: 'Scenario A: Smoke Test',
    testType: 'smoke',
    planFile: 'smoke-test.jmx',
    description: '1–5 virtual users verifying endpoint availability and JSON contracts across all Billing APIs.',
    defaults: { users: 3, rampUp: 5, duration: 60, thinkTimeMs: 500 },
    weights: { claimRead: 100, claimWrite: 100, paymentRead: 100, paymentWrite: 100, financialReport: 100 },
  },
  {
    id: 'load',
    name: 'Scenario B: Load Test',
    testType: 'load',
    planFile: 'load-test.jmx',
    description: '50 virtual users over 5 minutes measuring steady-state latency, throughput, and error rate.',
    defaults: { users: 50, rampUp: 30, duration: 300, thinkTimeMs: 400 },
    weights: { claimRead: 40, claimWrite: 15, paymentRead: 20, paymentWrite: 10, financialReport: 15 },
  },
  {
    id: 'stress',
    name: 'Scenario C: Stress Test',
    testType: 'stress',
    planFile: 'stress-test.jmx',
    description: 'Stepped ramp from 50 to 200 virtual users with automatic Safety Threshold Guard breaking-point protection.',
    defaults: { users: 200, rampUp: 60, duration: 360, thinkTimeMs: 200 },
    weights: { claimRead: 35, claimWrite: 20, paymentRead: 15, paymentWrite: 15, financialReport: 15 },
  },
  {
    id: 'spike',
    name: 'Scenario D: Spike Test',
    testType: 'spike',
    planFile: 'spike-test.jmx',
    description: 'Steady baseline concurrency with sudden high-concurrency burst and post-spike recovery observation.',
    defaults: { users: 120, rampUp: 5, duration: 240, thinkTimeMs: 250 },
    weights: { claimRead: 45, claimWrite: 15, paymentRead: 20, paymentWrite: 10, financialReport: 10 },
  },
  {
    id: 'endurance',
    name: 'Scenario E: Endurance (Soak) Test',
    testType: 'endurance',
    planFile: 'endurance-test.jmx',
    description: '30-minute controlled load to monitor memory stability, DB connection pool drift, and latency degradation.',
    defaults: { users: 30, rampUp: 60, duration: 1800, thinkTimeMs: 1000 },
    weights: { claimRead: 40, claimWrite: 15, paymentRead: 20, paymentWrite: 10, financialReport: 15 },
  },
  {
    id: 'billing-workflow',
    name: 'Scenario F: Mixed Billing Workload',
    testType: 'load',
    planFile: 'billing-workflow-test.jmx',
    description: 'Configurable realistic billing mix covering claim lookup, claim creation/update, payments, and financial reports.',
    defaults: { users: 40, rampUp: 20, duration: 300, thinkTimeMs: 500 },
    weights: { claimRead: 35, claimWrite: 20, paymentRead: 15, paymentWrite: 15, financialReport: 15 },
  },
];

const SCENARIO_MAP = new Map(SCENARIO_CATALOG.map((s) => [s.id, s]));

// In-memory runtime controls for active local JMeter child handles;
// when PostgreSQL persistence is enabled (P3), PostgreSQL is authoritative for all durable state.
const managedRuns = new Map();
const runtimeControls = new Map(); // runId -> { handle, stopRequested, completionPromise }
let activeRunId = null;
let schedulerTimer = null;
let drainingQueue = false;

// Injectable adapter options for deterministic unit tests (never used to bypass JMeter or security)
let executorAdapterOverrides = {};

function round(val, digits = 2) {
  const num = Number(val);
  return Number.isFinite(num) ? Number(num.toFixed(digits)) : 0;
}

function roundOrNull(val, digits = 2) {
  if (val === null || val === undefined) return null;
  const num = Number(val);
  return Number.isFinite(num) ? Number(num.toFixed(digits)) : null;
}

function assertValidRunId(runId) {
  if (typeof runId !== 'string' || !SAFE_RUN_ID_REGEX.test(runId)) {
    throw new ValidationError('Invalid runId format');
  }
}

function getResultsDir() {
  return process.env.JMETER_RESULTS_DIR || config.jmeter.resultsDir;
}

function parseJtlTimeSeries(jtlPath, bucketMs = 2000, expectedRunId = null) {
  const parsed = parseJtlFile(jtlPath, { bucketMs, expectedRunId });
  return parsed.valid ? parsed.timeSeries : [];
}

function buildPublicRunRecord(record) {
  if (!record) return null;
  const copy = { ...record };
  delete copy.abortController;
  return copy;
}

function sampleBackendTelemetry() {
  try {
    const snap = metricsCollector.getSnapshot();
    const dbMetrics = db.getDbMetrics();
    return {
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
  } catch (_) {
    return null;
  }
}

function aggregateRunScopedInfra(samples) {
  const valid = (samples || []).filter(Boolean);
  if (valid.length === 0) return null;

  const maxOrNull = (key) => {
    const nums = valid.map((s) => s[key]).filter((v) => typeof v === 'number' && Number.isFinite(v));
    return nums.length ? roundOrNull(Math.max(...nums)) : null;
  };
  const avgOrNull = (key) => {
    const nums = valid.map((s) => s[key]).filter((v) => typeof v === 'number' && Number.isFinite(v));
    return nums.length ? roundOrNull(nums.reduce((a, b) => a + b, 0) / nums.length) : null;
  };

  return {
    telemetryScope: 'run-scoped',
    capturedDuringRun: true,
    sampleCount: valid.length,
    capturedAt: valid[valid.length - 1].capturedAt,
    windowStartedAt: valid[0].capturedAt,
    windowEndedAt: valid[valid.length - 1].capturedAt,
    cpuPercent: maxOrNull('cpuPercent'),
    avgCpuPercent: avgOrNull('cpuPercent'),
    memoryUsedPercent: maxOrNull('memoryUsedPercent'),
    rssMb: maxOrNull('rssMb'),
    heapUsedMb: maxOrNull('heapUsedMb'),
    dbAvgQueryMs: avgOrNull('dbAvgQueryMs'),
    dbP95QueryMs: maxOrNull('dbP95QueryMs'),
    dbPoolTotalCount: maxOrNull('dbPoolTotalCount'),
    dbPoolIdleCount: avgOrNull('dbPoolIdleCount'),
    dbPoolWaitingCount: maxOrNull('dbPoolWaitingCount'),
  };
}

function normalizeDiskRun(meta, runDir, dirName) {
  const runId = meta.runId || dirName;
  const normalizedStatus = normalizeRunState(meta.status) || RUN_STATES.COMPLETED;
  const hasHtmlReport = fs.existsSync(path.join(runDir, 'html-report', 'index.html'));
  const hasJtl = fs.existsSync(path.join(runDir, 'results.jtl'));
  const hasLog = fs.existsSync(path.join(runDir, 'jmeter.log'));
  const normalizedSummary = meta.summary ? normalizeSummary(meta.summary) : null;

  return {
    ...meta,
    runId,
    status: normalizedStatus,
    summary: normalizedSummary,
    hasHtmlReport,
    htmlReportUrl: hasHtmlReport
      ? `/api/tests/runs/${encodeURIComponent(dirName)}/html-report/index.html`
      : null,
    artifacts: {
      jtl: hasJtl ? 'results.jtl' : meta.artifacts?.jtl || null,
      htmlReport: hasHtmlReport ? 'html-report/index.html' : null,
      statisticsJson: fs.existsSync(path.join(runDir, 'html-report', 'statistics.json'))
        ? 'html-report/statistics.json'
        : null,
      log: hasLog ? 'jmeter.log' : meta.artifacts?.log || null,
    },
  };
}

function listDiskRuns() {
  const resultsDir = getResultsDir();
  if (!fs.existsSync(resultsDir)) return [];

  const entries = fs.readdirSync(resultsDir, { withFileTypes: true });
  const runs = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || !SAFE_RUN_ID_REGEX.test(entry.name)) continue;
    const runDir = path.join(resultsDir, entry.name);
    const metaPath = path.join(runDir, 'run-metadata.json');
    if (!fs.existsSync(metaPath)) continue;

    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      runs.push(normalizeDiskRun(meta, runDir, entry.name));
    } catch (_) {
      // Skip unreadable metadata files cleanly
    }
  }

  return runs;
}

function listRuns() {
  const byId = new Map();
  for (const diskRun of listDiskRuns()) {
    byId.set(diskRun.runId, diskRun);
  }
  for (const [id, memRun] of managedRuns.entries()) {
    if (isActiveState(memRun.status) || !byId.has(id)) {
      byId.set(id, buildPublicRunRecord(memRun));
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    const tA = new Date(a.startedAt || 0).getTime();
    const tB = new Date(b.startedAt || 0).getTime();
    return tB - tA;
  });
}

function getRunById(runId) {
  assertValidRunId(runId);

  const memRun = managedRuns.get(runId);
  const runDir = path.join(getResultsDir(), runId);
  const metaPath = path.join(runDir, 'run-metadata.json');

  if (memRun && isActiveState(memRun.status)) {
    // Parse any JTL samples written so far by JMeter for live trend visibility (safe against partial tail row)
    const liveJtlPath = path.join(runDir, 'results.jtl');
    const liveParsed = fs.existsSync(liveJtlPath)
      ? parseJtlFile(liveJtlPath, { expectedRunId: runId })
      : null;
    return {
      ...buildPublicRunRecord(memRun),
      timeSeries: liveParsed?.valid ? liveParsed.timeSeries : [],
    };
  }

  if (fs.existsSync(metaPath)) {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const normalized = normalizeDiskRun(meta, runDir, runId);
    const jtlPath = path.join(runDir, 'results.jtl');
    const parsedJtl = fs.existsSync(jtlPath)
      ? parseJtlFile(jtlPath, { expectedRunId: runId })
      : null;

    // Prefer JTL-derived authoritative summary if metadata summary was missing
    const effectiveSummary =
      normalized.summary || (parsedJtl?.valid ? parsedJtl.summary : null);

    return {
      ...normalized,
      summary: effectiveSummary,
      timeSeries: parsedJtl?.valid ? parsedJtl.timeSeries : [],
      dataQuality: normalized.dataQuality || parsedJtl?.dataQuality || null,
    };
  }

  if (memRun) {
    return {
      ...buildPublicRunRecord(memRun),
      timeSeries: memRun.timeSeries || [],
    };
  }

  throw new NotFoundError(`Test run '${runId}' not found`);
}

function calcDelta(beforeVal, afterVal) {
  if (beforeVal === null || beforeVal === undefined || afterVal === null || afterVal === undefined) {
    return { before: beforeVal ?? null, after: afterVal ?? null, diff: null, percentChange: null };
  }
  const b = Number(beforeVal);
  const a = Number(afterVal);
  if (!Number.isFinite(b) || !Number.isFinite(a)) {
    return { before: null, after: null, diff: null, percentChange: null };
  }
  const diff = round(a - b);
  const pct = b !== 0 ? round(((a - b) / b) * 100) : a === 0 ? 0 : 100;
  return { before: round(b), after: round(a), diff, percentChange: pct };
}

function compareRuns(baselineId, candidateId) {
  if (!baselineId || !candidateId) {
    throw new ValidationError('Both baseline and candidate run IDs are required');
  }
  const baseline = getRunById(baselineId);
  const candidate = getRunById(candidateId);

  if (!baseline.summary || !candidate.summary) {
    throw new ValidationError('Both runs must have completed measured summaries to compare');
  }

  const bSum = baseline.summary;
  const cSum = candidate.summary;

  const endpointLabels = new Set([
    ...Object.keys(bSum.endpoints || {}),
    ...Object.keys(cSum.endpoints || {}),
  ]);

  const endpointComparison = [];
  for (const label of endpointLabels) {
    if (label.startsWith('TX_')) continue;
    const bEp = bSum.endpoints?.[label];
    const cEp = cSum.endpoints?.[label];
    if (!bEp || !cEp) continue;
    endpointComparison.push({
      endpoint: label,
      avgMs: calcDelta(bEp.avgMs, cEp.avgMs),
      p95Ms: calcDelta(bEp.p95Ms, cEp.p95Ms),
      p99Ms: calcDelta(bEp.p99Ms, cEp.p99Ms),
      throughputRps: calcDelta(bEp.throughputRps, cEp.throughputRps),
      errorPct: calcDelta(bEp.errorPct, cEp.errorPct),
    });
  }

  return {
    dataSource: 'measured-comparison',
    baseline: {
      runId: baseline.runId,
      scenario: baseline.scenario,
      startedAt: baseline.startedAt,
      workloadKey: baseline.workloadKey || null,
      workloadVersion: baseline.workloadVersion ?? null,
      definitionHash: baseline.executionContract?.workload?.definitionHash || null,
      summary: bSum,
    },
    candidate: {
      runId: candidate.runId,
      scenario: candidate.scenario,
      startedAt: candidate.startedAt,
      workloadKey: candidate.workloadKey || null,
      workloadVersion: candidate.workloadVersion ?? null,
      definitionHash: candidate.executionContract?.workload?.definitionHash || null,
      summary: cSum,
    },
    deltas: {
      avgResponseTimeMs: calcDelta(bSum.avgResponseTimeMs, cSum.avgResponseTimeMs),
      p90ResponseTimeMs: calcDelta(bSum.p90ResponseTimeMs, cSum.p90ResponseTimeMs),
      p95ResponseTimeMs: calcDelta(bSum.p95ResponseTimeMs, cSum.p95ResponseTimeMs),
      p99ResponseTimeMs: calcDelta(bSum.p99ResponseTimeMs, cSum.p99ResponseTimeMs),
      throughputRps: calcDelta(bSum.throughputRps, cSum.throughputRps),
      errorRatePct: calcDelta(bSum.errorRatePct, cSum.errorRatePct),
      totalRequests: calcDelta(bSum.totalRequests, cSum.totalRequests),
    },
    endpoints: endpointComparison.sort(
      (a, b) => Math.abs(b.p95Ms.diff || 0) - Math.abs(a.p95Ms.diff || 0)
    ),
  };
}

function validateStartRunInput(body) {
  if (!body || typeof body !== 'object') {
    throw new ValidationError('Request body must be a JSON object');
  }
  const scenarioId = String(body.scenario || '').trim();
  const scenario = SCENARIO_MAP.get(scenarioId);
  if (!scenario) {
    throw new ValidationError(
      `Invalid scenario '${scenarioId}'. Allowed: ${Array.from(SCENARIO_MAP.keys()).join(', ')}`
    );
  }

  const users =
    body.users !== undefined ? Number.parseInt(body.users, 10) : Math.min(20, scenario.defaults.users);
  const rampUp =
    body.rampUp !== undefined ? Number.parseInt(body.rampUp, 10) : Math.min(5, scenario.defaults.rampUp);
  const duration =
    body.duration !== undefined
      ? Number.parseInt(body.duration, 10)
      : Math.min(30, scenario.defaults.duration);
  const thinkTimeMs =
    body.thinkTimeMs !== undefined
      ? Number.parseInt(body.thinkTimeMs, 10)
      : scenario.defaults.thinkTimeMs;

  const errors = [];
  if (!Number.isInteger(users) || users < 1 || users > 200) {
    errors.push('users must be an integer between 1 and 200');
  }
  if (!Number.isInteger(rampUp) || rampUp < 1 || rampUp > 120) {
    errors.push('rampUp must be an integer between 1 and 120 seconds');
  }
  if (!Number.isInteger(duration) || duration < 5 || duration > 1800) {
    errors.push('duration must be an integer between 5 and 1800 seconds');
  }
  if (!Number.isInteger(thinkTimeMs) || thinkTimeMs < 0 || thinkTimeMs > 5000) {
    errors.push('thinkTimeMs must be an integer between 0 and 5000 ms');
  }

  // Optional Safety Threshold Guard overrides (primarily for Stress scenario)
  const safetyGuard = {};
  if (body.safetyGuard && typeof body.safetyGuard === 'object') {
    if (body.safetyGuard.maxErrorRatePct !== undefined) {
      const v = Number(body.safetyGuard.maxErrorRatePct);
      if (!Number.isFinite(v) || v < 0.1 || v > 100) {
        errors.push('safetyGuard.maxErrorRatePct must be between 0.1 and 100');
      } else {
        safetyGuard.maxErrorRatePct = v;
      }
    }
    if (body.safetyGuard.maxAvgLatencyMs !== undefined) {
      const v = Number(body.safetyGuard.maxAvgLatencyMs);
      if (!Number.isFinite(v) || v < 50 || v > 60000) {
        errors.push('safetyGuard.maxAvgLatencyMs must be between 50 and 60000 ms');
      } else {
        safetyGuard.maxAvgLatencyMs = v;
      }
    }
    if (body.safetyGuard.minSamples !== undefined) {
      const v = Number.parseInt(body.safetyGuard.minSamples, 10);
      if (!Number.isInteger(v) || v < 1 || v > 100000) {
        errors.push('safetyGuard.minSamples must be an integer between 1 and 100000');
      } else {
        safetyGuard.minSamples = v;
      }
    }
  }

  if (errors.length > 0) {
    throw new ValidationError('Invalid test execution parameters', errors);
  }

  const workload = body.workload && typeof body.workload === 'object' ? body.workload : {};
  const weights = {
    claimRead: Number.isFinite(Number(workload.claimRead))
      ? Math.min(100, Math.max(0, Number(workload.claimRead)))
      : scenario.weights.claimRead,
    claimWrite: Number.isFinite(Number(workload.claimWrite))
      ? Math.min(100, Math.max(0, Number(workload.claimWrite)))
      : scenario.weights.claimWrite,
    paymentRead: Number.isFinite(Number(workload.paymentRead))
      ? Math.min(100, Math.max(0, Number(workload.paymentRead)))
      : scenario.weights.paymentRead,
    paymentWrite: Number.isFinite(Number(workload.paymentWrite))
      ? Math.min(100, Math.max(0, Number(workload.paymentWrite)))
      : scenario.weights.paymentWrite,
    financialReport: Number.isFinite(Number(workload.financialReport))
      ? Math.min(100, Math.max(0, Number(workload.financialReport)))
      : scenario.weights.financialReport,
  };

  const appId = body.appId ? String(body.appId).trim() : 'sample-billing';
  const environmentId = body.environmentId ? String(body.environmentId).trim() : null;
  const environment = body.environment ? String(body.environment).trim() : null;
  const idempotencyKey = body.idempotencyKey ? String(body.idempotencyKey).trim().slice(0, 128) : null;
  const targetApp = appConfigService.getAppInternalById(appId);
  // Enforce P1 target authorization synchronously before accepting the run
  validateTargetUrl(targetApp.baseUrl, { isBuiltIn: Boolean(targetApp.builtIn) });

  return {
    scenario,
    users,
    rampUp,
    duration,
    thinkTimeMs,
    weights,
    safetyGuard,
    targetApp,
    appId,
    environmentId: environmentId || environment,
    idempotencyKey,
  };
}

async function validateStartRunInputAsync(body) {
  if (!isDbPersistenceEnabled()) {
    return validateStartRunInput(body);
  }
  // Reuse all parameter bounds validation, then resolve targetApp + environment from PostgreSQL
  if (!body || typeof body !== 'object') {
    throw new ValidationError('Request body must be a JSON object');
  }
  const appId = body.appId
    ? String(body.appId).trim()
    : body.applicationId
      ? String(body.applicationId).trim()
      : 'sample-billing';
  const envSelector = body.environmentId || body.environment || null;
  const targetApp = await appConfigService.getAppInternalByIdAsync(appId, envSelector);
  // Validate P1 target authorization before creating DB run/queue entries
  validateTargetUrl(targetApp.baseUrl, { isBuiltIn: Boolean(targetApp.builtIn) });

  // For compiled Workload Designer runs, allow omitting legacy `scenario` (defaults cleanly to 'load')
  const normalizedBody = body.workloadId
    ? {
        ...body,
        appId: 'sample-billing',
        scenario: body.scenario && SCENARIO_MAP.has(body.scenario) ? body.scenario : 'load',
      }
    : { ...body, appId: 'sample-billing' };

  const validated = validateStartRunInput(normalizedBody);
  return {
    ...validated,
    appId: targetApp.id,
    environmentId: targetApp.environmentId || `${targetApp.id}-default`,
    environmentName: targetApp.environmentName || 'default',
    targetApp,
  };
}

function detectSafetyGuardTripped(logPath) {
  if (!logPath || !fs.existsSync(logPath)) return null;
  try {
    const content = fs.readFileSync(logPath, 'utf8');
    const lines = content.split(/\r?\n/);
    const match = lines.find((line) => line.includes('[PEDP-SAFETY-GUARD]'));
    return match ? redactSensitiveText(match.trim()) : null;
  } catch (_) {
    return null;
  }
}

function validateHtmlReportDir(htmlReportDir) {
  const indexPath = path.join(htmlReportDir, 'index.html');
  const statsPath = path.join(htmlReportDir, 'statistics.json');

  if (!fs.existsSync(indexPath)) {
    return { valid: false, reason: 'html-report/index.html is missing' };
  }
  try {
    const stat = fs.statSync(indexPath);
    if (!stat.isFile() || stat.size === 0) {
      return { valid: false, reason: 'html-report/index.html is empty' };
    }
  } catch (err) {
    return { valid: false, reason: `Unable to read html-report/index.html: ${err.message}` };
  }

  if (!fs.existsSync(statsPath)) {
    return { valid: false, reason: 'html-report/statistics.json is missing (incomplete HTML report)' };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || (!parsed.Total && !parsed.TOTAL)) {
      return { valid: false, reason: 'html-report/statistics.json is missing Total summary' };
    }
  } catch (err) {
    return { valid: false, reason: `html-report/statistics.json is corrupt JSON: ${err.message}` };
  }

  return { valid: true, reason: null };
}

function persistRunMetadata(runDir, runRecord) {
  try {
    fs.mkdirSync(runDir, { recursive: true });
    const metaPath = path.join(runDir, 'run-metadata.json');
    const tmpPath = `${metaPath}.tmp-${process.pid}-${Date.now()}`;
    const persisted = buildPublicRunRecord(runRecord);
    fs.writeFileSync(tmpPath, JSON.stringify(persisted, null, 2), 'utf8');
    fs.renameSync(tmpPath, metaPath);
  } catch (err) {
    console.warn('[pedp-tests] Could not persist run-metadata.json:', redactSensitiveText(err.message));
  }
}

function clearActiveLockIfOwned(runId) {
  if (activeRunId === runId) {
    activeRunId = null;
  }
}

/**
 * Reconciles activeRunId to ensure stale/terminal state can never permanently block new runs.
 */
function reconcileActiveRunLock() {
  if (!activeRunId) return null;
  const current = managedRuns.get(activeRunId);
  if (!current || isTerminalState(current.status)) {
    activeRunId = null;
    return null;
  }
  return current;
}

function generateUniqueRunId(scenarioId, resultsDir) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const rand = crypto.randomBytes(4).toString('hex');
    const candidate = `${scenarioId}-${stamp}-${rand}`;
    if (!managedRuns.has(candidate) && !fs.existsSync(path.join(resultsDir, candidate))) {
      return candidate;
    }
  }
  return `${scenarioId}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * Shared single authoritative JMeter run execution lifecycle.
 * Used identically by both durable PostgreSQL queue execution (P3) and DB-less unit tests.
 */
async function executeRunLifecycle({
  runId,
  runRecord,
  params,
  runDir,
  control,
  adapterOptions,
  durableDb = false,
}) {
  const startMs = Date.now();
  const infraSamples = [];
  let pollTimer = null;
  let leaseTimer = null;
  const workerId = getWorkerId();
  const leaseDurationMs = Number(
    adapterOptions.leaseDurationMs || config.execution.leaseDurationMs || 60000
  );
  const leaseHeartbeatMs = Number(
    adapterOptions.leaseHeartbeatMs || config.execution.leaseHeartbeatMs || 15000
  );

  const stopTimers = () => {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (leaseTimer) {
      clearInterval(leaseTimer);
      leaseTimer = null;
    }
  };

  try {
    if (control.stopRequested) {
      transitionRunState(runRecord, RUN_STATES.CANCELLED, 'Cancelled before JMeter launch');
      runRecord.endedAt = new Date().toISOString();
      persistRunMetadata(runDir, runRecord);
      if (durableDb) {
        await runQueueRepository.finalizeRun({
          runId,
          status: RUN_STATES.CANCELLED,
          runRecord,
          cancellationReason: 'Cancelled before JMeter launch',
        });
      }
      return;
    }

    if (runRecord.status === RUN_STATES.QUEUED) {
      transitionRunState(runRecord, RUN_STATES.STARTING, 'Preparing isolated JMeter execution');
    }
    persistRunMetadata(runDir, runRecord);

    const handle = await launchJMeterRun(
      {
        runId,
        scenario: params.scenario,
        params,
        runDir,
      },
      adapterOptions
    );

    control.handle = handle;
    runRecord.pid = handle.pid;
    runRecord.processStartedAt = handle.processStartedAt || new Date().toISOString();
    runRecord.processFingerprint = handle.processFingerprint || runId;
    runRecord.egressProxyPort = handle.egressProxyPort ?? null;
    runRecord.authorizedTargetMeta = handle.authorizedTargetMeta || {};

    if (control.stopRequested) {
      if (runRecord.status !== RUN_STATES.STOPPING) {
        transitionRunState(runRecord, RUN_STATES.STOPPING, 'Stop requested during launch');
      }
      handle.cancel();
    } else {
      transitionRunState(runRecord, RUN_STATES.RUNNING, `JMeter PID ${handle.pid ?? 'unknown'} started`);
    }

    if (durableDb) {
      await runQueueRepository.markRunProcessStarted({
        runId,
        workerId,
        pid: handle.pid,
        processStartedAt: runRecord.processStartedAt,
        processFingerprint: runRecord.processFingerprint,
        egressProxyPort: runRecord.egressProxyPort,
        authorizedTargetMeta: runRecord.authorizedTargetMeta,
        leaseDurationMs,
        stateHistory: runRecord.stateHistory,
      });

      leaseTimer = setInterval(() => {
        if (isTerminalState(runRecord.status)) return;
        runQueueRepository.renewLease(runId, workerId, leaseDurationMs).catch(() => {});
      }, leaseHeartbeatMs);
      if (typeof leaseTimer.unref === 'function') {
        leaseTimer.unref();
      }
    }

    // P5: Start non-blocking observability collection if mappings exist (never blocks JMeter)
    try {
      observabilityService.onRunStarted(runRecord, adapterOptions.observabilityOptions || {});
    } catch (_) {
      // Telemetry failures never impact JMeter execution
    }

    // Capture run-scoped backend telemetry during active JMeter execution window
    infraSamples.push(sampleBackendTelemetry());
    const progressPollMs = Number.isFinite(Number(adapterOptions.progressPollMs))
      ? Number(adapterOptions.progressPollMs)
      : 2000;
    if (progressPollMs > 0) {
      pollTimer = setInterval(() => {
        if (isTerminalState(runRecord.status)) return;
        runRecord.elapsedSeconds = Math.floor((Date.now() - startMs) / 1000);
        runRecord.progress.percentComplete = Math.min(
          99,
          Math.round(((Date.now() - startMs) / (params.duration * 1000)) * 100)
        );
        infraSamples.push(sampleBackendTelemetry());

        if (fs.existsSync(handle.jtlPath)) {
          const liveParsed = parseJtlFile(handle.jtlPath, { expectedRunId: runId });
          if (liveParsed.valid && liveParsed.summary) {
            runRecord.progress.completedRequests = liveParsed.summary.totalRequests ?? 0;
            runRecord.progress.errorCount = liveParsed.summary.errorCount ?? 0;
            const lastPt = liveParsed.timeSeries[liveParsed.timeSeries.length - 1];
            runRecord.progress.activeUsers = lastPt?.activeThreads ?? 0;
          }
        }
      }, progressPollMs);
      if (typeof pollTimer.unref === 'function') {
        pollTimer.unref();
      }
    }

    const outcome = await handle.completionPromise;
    stopTimers();
    infraSamples.push(sampleBackendTelemetry());

    const elapsedSec = Math.max(0.01, (Date.now() - startMs) / 1000);
    runRecord.endedAt = new Date().toISOString();
    runRecord.elapsedSeconds = round(elapsedSec, 2);
    runRecord.exitCode = outcome.exitCode;
    runRecord.signal = outcome.signal;
    runRecord.progress.activeUsers = 0;
    runRecord.infraSnapshot = aggregateRunScopedInfra(infraSamples);

    // Inspect produced artifacts strictly
    const htmlReportDir = path.join(runDir, 'html-report');
    const htmlValidation = validateHtmlReportDir(htmlReportDir);
    const hasHtmlReport = htmlValidation.valid;
    const hasStatsJson = fs.existsSync(path.join(htmlReportDir, 'statistics.json'));
    const hasJtl = fs.existsSync(handle.jtlPath);
    const hasLog = fs.existsSync(handle.logPath);
    const safetyGuardReason = detectSafetyGuardTripped(handle.logPath);

    runRecord.hasHtmlReport = hasHtmlReport;
    runRecord.htmlReportUrl = hasHtmlReport
      ? `/api/tests/runs/${encodeURIComponent(runId)}/html-report/index.html`
      : null;
    runRecord.safetyGuardTripped = Boolean(safetyGuardReason);
    runRecord.safetyGuardReason = safetyGuardReason;
    runRecord.egressSecurity = outcome.egressSecurity || null;
    runRecord.artifacts = {
      jtl: hasJtl ? 'results.jtl' : null,
      htmlReport: hasHtmlReport ? 'html-report/index.html' : null,
      statisticsJson: hasStatsJson ? 'html-report/statistics.json' : null,
      log: hasLog ? 'jmeter.log' : null,
    };

    const jtlResult = hasJtl
      ? parseJtlFile(handle.jtlPath, { expectedRunId: runId })
      : {
          valid: false,
          reason: 'JMeter did not produce results.jtl',
          summary: null,
          timeSeries: [],
          dataQuality: null,
        };

    runRecord.dataQuality = jtlResult.dataQuality || null;
    if (jtlResult.valid && jtlResult.summary) {
      runRecord.summary = jtlResult.summary;
      runRecord.progress.completedRequests = jtlResult.summary.totalRequests ?? 0;
      runRecord.progress.errorCount = jtlResult.summary.errorCount ?? 0;
    }

    if (outcome.stderrTail) {
      runRecord.stderrTail = outcome.stderrTail;
    }

    const hasZeroRequests =
      Boolean(jtlResult.dataQuality?.zeroRequests) ||
      jtlResult.summary?.totalRequests === 0;
    const isTruncatedOrPartialJtl =
      Boolean(jtlResult.dataQuality?.partial) ||
      Number(jtlResult.dataQuality?.malformedRows || 0) > 0;

    let dataQualityStatus = 'valid';
    if (control.stopRequested || runRecord.status === RUN_STATES.STOPPING) {
      if (runRecord.dataQuality) {
        runRecord.dataQuality.partial = true;
      }
      dataQualityStatus = hasJtl ? 'partial' : 'missing';
      transitionRunState(
        runRecord,
        RUN_STATES.CANCELLED,
        `Cancelled by operator (exitCode=${outcome.exitCode}, signal=${outcome.signal || 'none'})`
      );
    } else if (outcome.spawnError) {
      dataQualityStatus = 'missing';
      runRecord.error = `Failed to launch Apache JMeter: ${outcome.spawnError}`;
      transitionRunState(runRecord, RUN_STATES.FAILED, 'JMeter process spawn error');
    } else if (outcome.exitCode !== 0) {
      if (runRecord.dataQuality) {
        runRecord.dataQuality.partial = true;
      }
      dataQualityStatus = hasJtl ? 'partial' : 'missing';
      runRecord.error = redactSensitiveText(
        `JMeter exited with non-zero code ${outcome.exitCode}${outcome.signal ? ` (signal ${outcome.signal})` : ''}${outcome.stderrTail ? `: ${outcome.stderrTail.slice(-300)}` : ''}`
      );
      transitionRunState(runRecord, RUN_STATES.FAILED, `Non-zero exit code ${outcome.exitCode}`);
    } else if (safetyGuardReason) {
      dataQualityStatus = 'partial';
      runRecord.error = `Safety Threshold Guard stopped execution early: ${safetyGuardReason}`;
      transitionRunState(runRecord, RUN_STATES.FAILED, 'Safety Threshold Guard tripped');
    } else if (!jtlResult.valid || !jtlResult.summary) {
      dataQualityStatus = hasJtl ? 'malformed' : 'missing';
      runRecord.error = `JMeter exited cleanly (code 0) but result artifact validation failed: ${jtlResult.reason || 'invalid JTL'}`;
      transitionRunState(runRecord, RUN_STATES.FAILED, 'JTL artifact validation failed');
    } else if (hasZeroRequests) {
      dataQualityStatus = 'zero_requests';
      runRecord.error = 'JMeter exited cleanly (code 0) but recorded 0 measured HTTP requests in results.jtl';
      transitionRunState(runRecord, RUN_STATES.FAILED, 'Zero measured requests');
    } else if (isTruncatedOrPartialJtl) {
      dataQualityStatus = 'partial';
      runRecord.error = `JMeter JTL artifact is truncated or malformed (${jtlResult.dataQuality.malformedRows} malformed row(s)); run cannot be marked COMPLETED`;
      transitionRunState(runRecord, RUN_STATES.FAILED, 'Truncated/malformed JTL');
    } else if (!htmlValidation.valid) {
      dataQualityStatus = 'partial';
      runRecord.error = `JMeter HTML dashboard report is incomplete or corrupt: ${htmlValidation.reason}`;
      transitionRunState(runRecord, RUN_STATES.FAILED, 'Incomplete HTML report');
    } else {
      dataQualityStatus = 'valid';
      runRecord.progress.percentComplete = 100;
      transitionRunState(runRecord, RUN_STATES.COMPLETED, 'JMeter exited 0 with valid JTL and HTML report artifacts');
    }

    persistRunMetadata(runDir, runRecord);

    if (durableDb) {
      await runQueueRepository.finalizeRun({
        runId,
        status: runRecord.status,
        runRecord,
        dataQualityStatus,
        failureDiagnostics:
          runRecord.status === RUN_STATES.FAILED
            ? {
                exitCode: runRecord.exitCode,
                signal: runRecord.signal,
                safetyGuardTripped: runRecord.safetyGuardTripped,
                htmlReportValid: htmlValidation.valid,
                htmlReportReason: htmlValidation.reason,
                dataQualityStatus,
              }
            : null,
        cancellationReason:
          runRecord.status === RUN_STATES.CANCELLED ? 'Cancelled by operator' : null,
      });

      await recordAuditEventAsync({
        action: `RUN_${runRecord.status}`,
        actor: 'execution-engine',
        entityType: 'run',
        entityId: runId,
        outcome: runRecord.status.toLowerCase(),
        metadata: {
          scenario: runRecord.scenario,
          appId: runRecord.appId,
          exitCode: runRecord.exitCode,
          totalRequests: runRecord.summary?.totalRequests ?? null,
          errorRatePct: runRecord.summary?.errorRatePct ?? null,
          dataQualityStatus,
        },
      });
    }

    // P5: Trigger final asynchronous observability correlation collection after terminal JMeter status
    // Strictly isolated: telemetry errors NEVER change JMeter run status
    try {
      observabilityService.onRunCompleted(runRecord, adapterOptions.observabilityOptions || {});
    } catch (_) {
      // Telemetry failures never affect execution outcome
    }

    // P6: Trigger non-blocking performance intelligence analysis after terminal COMPLETED JMeter run
    // Strictly isolated: intelligence/AI errors NEVER change JMeter run status
    try {
      intelligenceService.onRunCompleted(runRecord, adapterOptions.intelligenceOptions || {});
    } catch (_) {
      // Intelligence failures never affect execution outcome
    }
  } catch (err) {
    stopTimers();
    runRecord.endedAt = new Date().toISOString();
    runRecord.elapsedSeconds = round(Math.max(0, (Date.now() - startMs) / 1000), 2);
    runRecord.progress.activeUsers = 0;
    runRecord.error = redactSensitiveText(err.message);
    if (!isTerminalState(runRecord.status)) {
      transitionRunState(runRecord, RUN_STATES.FAILED, 'Unhandled execution error');
    }
    persistRunMetadata(runDir, runRecord);

    if (durableDb) {
      await runQueueRepository.finalizeRun({
        runId,
        status: RUN_STATES.FAILED,
        runRecord,
        dataQualityStatus: 'missing',
        failureDiagnostics: { unhandledError: runRecord.error },
      }).catch(() => {});
    }
  } finally {
    stopTimers();
    clearActiveLockIfOwned(runId);
    if (durableDb) {
      // Immediately attempt to claim the next FIFO queued run once a slot frees up
      setImmediate(() => {
        drainQueueOnce().catch(() => {});
      });
    }
  }
}

/**
 * Starts a dashboard-triggered performance test via Apache JMeter (single authoritative path).
 * Never runs an in-process Node.js fetch loop.
 */
function startManagedRun(rawInput, runtimeOverrides = {}) {
  const existingActive = reconcileActiveRunLock();
  if (existingActive) {
    throw new AppError(
      `A test run (${existingActive.runId}) is already ${existingActive.status}. Stop it or wait for completion before starting another.`,
      409,
      'RunAlreadyActive'
    );
  }

  const params = validateStartRunInput(rawInput);
  const resultsDir = getResultsDir();
  const runId = generateUniqueRunId(params.scenario.id, resultsDir);
  const runDir = path.join(resultsDir, runId);

  const scenarioWl = buildWorkloadFromPredefinedScenario({
    scenario: params.scenario,
    users: params.users,
    rampUp: params.rampUp,
    duration: params.duration,
    thinkTimeMs: params.thinkTimeMs,
    weights: params.weights,
    safetyGuard: params.safetyGuard,
    applicationId: params.targetApp.id,
    environmentId: params.targetApp.environmentId || `${params.targetApp.id}-default`,
    environmentPolicy: params.targetApp.workloadPolicy || null,
  });

  const executionContract = buildExecutionContract({
    runId,
    application: {
      id: params.targetApp.id,
      name: params.targetApp.name,
      builtIn: Boolean(params.targetApp.builtIn),
    },
    environment: {
      id: params.targetApp.environmentId || `${params.targetApp.id}-default`,
      name: params.targetApp.environmentName || 'default',
      baseUrl: params.targetApp.baseUrl,
      healthPath: params.targetApp.healthPath || '/health',
    },
    workloadDefinition: scenarioWl.definition,
    workloadVersion: 1,
    workloadDefinitionDbId: null,
    effectivePolicy: scenarioWl.effectivePolicy,
    executionMetadata: {
      runId,
      scenario: params.scenario.id,
    },
  });

  const runRecord = {
    runId,
    scenario: params.scenario.id,
    testType: params.scenario.testType,
    planFile: params.targetApp.builtIn ? params.scenario.planFile : `custom-${params.targetApp.id}.jmx`,
    appId: params.targetApp.id,
    applicationName: params.targetApp.name,
    target: params.targetApp.baseUrl,
    datadogMode: config.datadog.mode,
    executor: 'apache-jmeter-5.6.3',
    dataSource: 'measured-jmeter-jtl',
    workloadKey: scenarioWl.definition.workloadId,
    workloadVersion: 1,
    executionContract,
    status: RUN_STATES.QUEUED,
    stateHistory: [{ from: null, to: RUN_STATES.QUEUED, at: new Date().toISOString() }],
    startedAt: new Date().toISOString(),
    endedAt: null,
    elapsedSeconds: 0,
    exitCode: null,
    signal: null,
    pid: null,
    error: null,
    config: {
      users: params.users,
      rampUp: params.rampUp,
      duration: params.duration,
      thinkTimeMs: params.thinkTimeMs,
      weights: params.weights,
      ...(Object.keys(params.safetyGuard).length > 0 ? { safetyGuard: params.safetyGuard } : {}),
    },
    progress: {
      activeUsers: 0,
      completedRequests: 0,
      errorCount: 0,
      percentComplete: 0,
    },
    summary: null,
    dataQuality: null,
    units: MEASUREMENT_UNITS,
    infraSnapshot: null,
    hasHtmlReport: false,
    htmlReportUrl: null,
    artifacts: {
      jtl: 'results.jtl',
      htmlReport: null,
      statisticsJson: null,
      log: 'jmeter.log',
    },
  };

  managedRuns.set(runId, runRecord);
  activeRunId = runId;

  const control = {
    handle: null,
    stopRequested: false,
    completionPromise: null,
  };
  runtimeControls.set(runId, control);

  const adapterOptions = {
    ...executorAdapterOverrides,
    ...runtimeOverrides,
  };

  // Launch isolated JMeter child process asynchronously so POST /api/tests/runs returns 202 Accepted cleanly
  control.completionPromise = executeRunLifecycle({
    runId,
    runRecord,
    params,
    runDir,
    control,
    adapterOptions,
    durableDb: false,
  });

  return buildPublicRunRecord(runRecord);
}

/**
 * Durable PostgreSQL-backed run submission (P3):
 * Atomically inserts `perf_runs` + `perf_execution_queue` (FIFO) and triggers the
 * transactional queue claim scheduler. Falls back to `startManagedRun` only when
 * PostgreSQL persistence is disabled (isolated DB-less unit tests).
 */
async function startManagedRunAsync(rawInput, runtimeOverrides = {}) {
  if (!isDbPersistenceEnabled()) {
    return startManagedRun(rawInput, runtimeOverrides);
  }

  const params = await validateStartRunInputAsync(rawInput);
  const resultsDir = getResultsDir();
  const runId = generateUniqueRunId(params.scenario.id, resultsDir);
  const nowIso = new Date().toISOString();

  // P4.1 + P4.2: Build & validate engine-independent ExecutionContract before enqueueing.
  // Supports immutable persisted workload + journey + dataset versions AND all 6 predefined scenarios.
  let workloadDefDbId = null;
  let workloadKey = null;
  let workloadVersion = 1;
  let journeyDbId = null;
  let journeyKey = null;
  let journeyVersion = null;
  let resolvedJourneys = [];
  let datasetDbId = null;
  let datasetKey = null;
  let datasetVersion = null;
  let datasetChecksumSha256 = null;
  let resolvedDatasets = [];
  let contractWorkloadDef = null;
  let effectivePolicy = null;

  if (rawInput?.workloadId) {
    const persistedWl = await workloadRepository.getWorkloadByKey(String(rawInput.workloadId).trim(), {
      version: rawInput.workloadVersion ?? null,
    });
    const validatedWl = assertValidWorkloadForTarget(persistedWl, {
      targetBaseUrl: params.targetApp.baseUrl,
      isBuiltIn: Boolean(params.targetApp.builtIn),
      environmentPolicy: params.targetApp.workloadPolicy || null,
      requireName: true,
    });
    workloadDefDbId = persistedWl.dbId;
    workloadKey = persistedWl.workloadId;
    workloadVersion = persistedWl.versionNumber;
    effectivePolicy = validatedWl.effectivePolicy;
    contractWorkloadDef = persistedWl;
  } else {
    const scenarioWl = buildWorkloadFromPredefinedScenario({
      scenario: params.scenario,
      users: params.users,
      rampUp: params.rampUp,
      duration: params.duration,
      thinkTimeMs: params.thinkTimeMs,
      weights: params.weights,
      safetyGuard: params.safetyGuard,
      applicationId: params.targetApp.id,
      environmentId: params.environmentId,
      environmentPolicy: params.targetApp.workloadPolicy || null,
    });
    workloadKey = scenarioWl.definition.workloadId;
    workloadVersion = 1;
    effectivePolicy = scenarioWl.effectivePolicy;
    contractWorkloadDef = scenarioWl.definition;
  }

  // Optional P4.2 immutable Journey version resolution
  if (rawInput?.journeyId) {
    const persistedJourney = await journeyRepository.getJourneyByKey(String(rawInput.journeyId).trim(), {
      version: rawInput.journeyVersion ?? null,
    });
    if (persistedJourney.applicationId !== params.targetApp.id) {
      throw new ValidationError(
        `Journey '${persistedJourney.journeyKey}' belongs to application '${persistedJourney.applicationId}', not '${params.targetApp.id}'`
      );
    }
    journeyDbId = persistedJourney.dbId;
    journeyKey = persistedJourney.journeyKey;
    journeyVersion = persistedJourney.versionNumber;
    resolvedJourneys = [persistedJourney];
  }

  // Optional P4.2 Dataset validation & SHA-256 checksum verification on disk
  if (rawInput?.datasetId) {
    const dsCheck = await datasetRepository.validateStoredDataset(String(rawInput.datasetId).trim(), {
      version: rawInput.datasetVersion ?? null,
      applicationId: params.targetApp.id,
      environmentId: params.environmentId,
    });
    if (!dsCheck.valid) {
      throw new ValidationError(
        `Dataset '${rawInput.datasetId}' failed integrity validation before execution`,
        dsCheck.errors
      );
    }
    datasetDbId = dsCheck.dataset.dbId;
    datasetKey = dsCheck.dataset.datasetKey;
    datasetVersion = dsCheck.dataset.versionNumber;
    datasetChecksumSha256 = dsCheck.dataset.checksumSha256;
    resolvedDatasets = [{ ...dsCheck.dataset, resolvedPath: dsCheck.resolvedPath }];
  }

  const executionContract = buildExecutionContract({
    runId,
    application: {
      id: params.targetApp.id,
      name: params.targetApp.name,
      builtIn: Boolean(params.targetApp.builtIn),
    },
    environment: {
      id: params.environmentId,
      name: params.environmentName || 'default',
      baseUrl: params.targetApp.baseUrl,
      healthPath: params.targetApp.healthPath || '/health',
    },
    workloadDefinition: contractWorkloadDef,
    workloadVersion,
    workloadDefinitionDbId: workloadDefDbId,
    journeys: resolvedJourneys,
    datasets: resolvedDatasets,
    effectivePolicy,
    executionMetadata: {
      runId,
      scenario: params.scenario.id,
      idempotencyKey: params.idempotencyKey || null,
    },
  });

  // P4.2: Pre-compile & validate JMX BEFORE enqueueing so invalid plans never enter the queue
  if (resolvedJourneys.length > 0) {
    compileExecutionContractToJmx({
      executionContract,
      journeys: resolvedJourneys,
      datasets: resolvedDatasets,
      headerPropEntries: [],
      runDir: null,
    });
  }

  const runRecord = {
    runId,
    scenario: params.scenario.id,
    testType: params.scenario.testType,
    planFile:
      resolvedJourneys.length > 0
        ? `compiled-${workloadKey}-v${workloadVersion}.jmx`
        : params.targetApp.builtIn
          ? params.scenario.planFile
          : `custom-${params.targetApp.id}.jmx`,
    appId: params.targetApp.id,
    environmentId: params.environmentId,
    environmentName: params.environmentName || 'default',
    applicationName: params.targetApp.name,
    target: params.targetApp.baseUrl,
    datadogMode: config.datadog.mode,
    executor: 'apache-jmeter-5.6.3',
    dataSource: 'measured-jmeter-jtl',
    workloadDefinitionId: workloadDefDbId,
    workloadKey,
    workloadVersion,
    journeyId: journeyDbId,
    journeyKey,
    journeyVersion,
    datasetId: datasetDbId,
    datasetKey,
    datasetVersion,
    datasetChecksumSha256,
    executionContract,
    status: RUN_STATES.QUEUED,
    stateHistory: [{ from: null, to: RUN_STATES.QUEUED, at: nowIso }],
    startedAt: nowIso,
    endedAt: null,
    elapsedSeconds: 0,
    exitCode: null,
    signal: null,
    pid: null,
    error: null,
    config: {
      users: params.users,
      rampUp: params.rampUp,
      duration: params.duration,
      thinkTimeMs: params.thinkTimeMs,
      weights: params.weights,
      ...(Object.keys(params.safetyGuard).length > 0 ? { safetyGuard: params.safetyGuard } : {}),
    },
    progress: {
      activeUsers: 0,
      completedRequests: 0,
      errorCount: 0,
      percentComplete: 0,
    },
    summary: null,
    dataQuality: null,
    units: MEASUREMENT_UNITS,
    infraSnapshot: null,
    hasHtmlReport: false,
    htmlReportUrl: null,
    artifacts: {
      jtl: 'results.jtl',
      htmlReport: null,
      statisticsJson: null,
      log: 'jmeter.log',
    },
  };

  const configSnapshot = {
    appId: params.targetApp.id,
    environmentId: params.environmentId,
    environmentName: params.environmentName || 'default',
    applicationName: params.targetApp.name,
    baseUrl: params.targetApp.baseUrl,
    endpoints: params.targetApp.endpoints || [],
    datadogMode: config.datadog.mode,
    units: MEASUREMENT_UNITS,
  };

  const enqueued = await runQueueRepository.enqueueRun({
    runRecord,
    applicationId: params.targetApp.id,
    environmentId: params.environmentId,
    environmentName: params.environmentName || 'default',
    configSnapshot,
    workloadDefinitionId: workloadDefDbId,
    workloadKey,
    workloadVersion,
    journeyId: journeyDbId,
    journeyKey,
    journeyVersion,
    datasetId: datasetDbId,
    datasetKey,
    datasetVersion,
    datasetChecksumSha256,
    executionContract,
    idempotencyKey: params.idempotencyKey || null,
    priority: Number.isInteger(rawInput?.priority) ? rawInput.priority : 0,
    maxRetries: Number.isInteger(rawInput?.maxRetries) ? Math.max(0, Math.min(3, rawInput.maxRetries)) : 0,
  });

  runRecord.queuePosition = enqueued.queuePosition;

  // Trigger immediate FIFO claim attempt (respects maxConcurrentRuns across instances)
  if (!runtimeOverrides.deferDrain) {
    setImmediate(() => {
      drainQueueOnce(runtimeOverrides).catch(() => {});
    });
  }

  return buildPublicRunRecord(runRecord);
}

/**
 * Claims and starts the next eligible FIFO queued run via PostgreSQL `FOR UPDATE SKIP LOCKED`.
 * Safe to invoke concurrently from multiple timers or backend instances.
 */
async function drainQueueOnce(runtimeOverrides = {}) {
  if (!isDbPersistenceEnabled() || drainingQueue) return null;
  drainingQueue = true;

  try {
    const maxConcurrentRuns = Number(
      runtimeOverrides.maxConcurrentRuns ||
        executorAdapterOverrides.maxConcurrentRuns ||
        process.env.PEDP_MAX_CONCURRENT_RUNS ||
        config.execution.maxConcurrentRuns ||
        1
    );
    const leaseDurationMs = Number(
      runtimeOverrides.leaseDurationMs || config.execution.leaseDurationMs || 60000
    );

    const claimed = await runQueueRepository.claimNextQueuedRun({
      workerId: getWorkerId(),
      maxConcurrentRuns,
      leaseDurationMs,
    });
    if (!claimed) return null;

    const dbRun = await runQueueRepository.getRunById(claimed.runId);
    const scenario = SCENARIO_MAP.get(claimed.scenario);
    const targetApp = await appConfigService.getAppInternalByIdAsync(
      claimed.applicationId,
      claimed.environmentId
    );
    validateTargetUrl(targetApp.baseUrl, { isBuiltIn: Boolean(targetApp.builtIn) });

    const workload = claimed.workloadConfig || {};
    let compiledPlan = null;
    if (dbRun.journeyKey && dbRun.executionContract) {
      const journey = await journeyRepository.getJourneyByKey(dbRun.journeyKey, {
        version: dbRun.journeyVersion,
        includeDeleted: true,
      });
      let compiledDatasets = [];
      if (dbRun.datasetKey) {
        const dsCheck = await datasetRepository.validateStoredDataset(dbRun.datasetKey, {
          version: dbRun.datasetVersion,
          applicationId: claimed.applicationId,
        });
        if (!dsCheck.valid) {
          throw new ValidationError(
            `Dataset '${dbRun.datasetKey}' failed integrity check at execution launch`,
            dsCheck.errors
          );
        }
        compiledDatasets = [{ ...dsCheck.dataset, resolvedPath: dsCheck.resolvedPath }];
      }
      compiledPlan = {
        executionContract: dbRun.executionContract,
        journeys: [journey],
        datasets: compiledDatasets,
      };
    }

    const params = {
      scenario,
      users: workload.users,
      rampUp: workload.rampUp,
      duration: workload.duration,
      thinkTimeMs: workload.thinkTimeMs,
      weights: workload.weights || scenario.weights,
      safetyGuard: workload.safetyGuard || {},
      targetApp,
      ...(compiledPlan ? { compiledPlan } : {}),
    };

    const runDir = path.join(getResultsDir(), claimed.runId);
    const runRecord = {
      ...dbRun,
      status: RUN_STATES.STARTING,
      progress: { activeUsers: 0, completedRequests: 0, errorCount: 0, percentComplete: 0 },
    };

    managedRuns.set(claimed.runId, runRecord);
    activeRunId = claimed.runId;

    const control = {
      handle: null,
      stopRequested: false,
      completionPromise: null,
    };
    runtimeControls.set(claimed.runId, control);

    const adapterOptions = {
      ...executorAdapterOverrides,
      ...runtimeOverrides,
    };

    control.completionPromise = executeRunLifecycle({
      runId: claimed.runId,
      runRecord,
      params,
      runDir,
      control,
      adapterOptions,
      durableDb: true,
    });

    return claimed.runId;
  } finally {
    drainingQueue = false;
  }
}

function startScheduler(options = {}) {
  if (schedulerTimer) return;
  const pollMs = Number(options.pollMs || config.execution.queuePollIntervalMs || 1500);
  schedulerTimer = setInterval(() => {
    if (!isDbPersistenceEnabled()) return;
    runQueueRepository
      .releaseExpiredLeases()
      .then(() => drainQueueOnce())
      .catch(() => {});
  }, pollMs);
  if (typeof schedulerTimer.unref === 'function') {
    schedulerTimer.unref();
  }
  // Immediate kick on startup so queued runs from prior graceful shutdown resume promptly
  setImmediate(() => {
    drainQueueOnce().catch(() => {});
  });
}

function stopScheduler() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

async function listRunsAsync() {
  if (!isDbPersistenceEnabled()) {
    return listRuns();
  }
  const dbRuns = await runQueueRepository.listRuns({ limit: 200 });
  const byId = new Map(dbRuns.map((r) => [r.runId, r]));
  for (const [id, memRun] of managedRuns.entries()) {
    if (isActiveState(memRun.status)) {
      byId.set(id, buildPublicRunRecord(memRun));
    }
  }
  return Array.from(byId.values()).sort((a, b) => {
    const tA = new Date(a.startedAt || a.requestedAt || 0).getTime();
    const tB = new Date(b.startedAt || b.requestedAt || 0).getTime();
    return tB - tA;
  });
}

async function getRunByIdAsync(runId) {
  assertValidRunId(runId);
  if (!isDbPersistenceEnabled()) {
    return getRunById(runId);
  }

  const memRun = managedRuns.get(runId);
  const runDir = path.join(getResultsDir(), runId);
  if (memRun && isActiveState(memRun.status)) {
    const liveJtlPath = path.join(runDir, 'results.jtl');
    const liveParsed = fs.existsSync(liveJtlPath)
      ? parseJtlFile(liveJtlPath, { expectedRunId: runId })
      : null;
    return {
      ...buildPublicRunRecord(memRun),
      timeSeries: liveParsed?.valid ? liveParsed.timeSeries : [],
    };
  }

  const dbRun = await runQueueRepository.getRunById(runId);
  if (!dbRun) {
    // Fallback to legacy disk-only run if present (e.g. historical pre-P3 artifact)
    const metaPath = path.join(runDir, 'run-metadata.json');
    if (fs.existsSync(metaPath)) {
      return getRunById(runId);
    }
    throw new NotFoundError(`Test run '${runId}' not found`);
  }

  const jtlPath = path.join(runDir, 'results.jtl');
  const parsedJtl = fs.existsSync(jtlPath)
    ? parseJtlFile(jtlPath, { expectedRunId: runId })
    : null;
  return {
    ...dbRun,
    summary: dbRun.summary || (parsedJtl?.valid ? parsedJtl.summary : null),
    timeSeries: parsedJtl?.valid ? parsedJtl.timeSeries : [],
  };
}

async function compareRunsAsync(baselineId, candidateId) {
  if (!isDbPersistenceEnabled()) {
    return compareRuns(baselineId, candidateId);
  }
  if (!baselineId || !candidateId) {
    throw new ValidationError('Both baseline and candidate run IDs are required');
  }
  const baseline = await getRunByIdAsync(baselineId);
  const candidate = await getRunByIdAsync(candidateId);
  if (!baseline.summary || !candidate.summary) {
    throw new ValidationError('Both runs must have completed measured summaries to compare');
  }

  const bSum = baseline.summary;
  const cSum = candidate.summary;
  const endpointLabels = new Set([
    ...Object.keys(bSum.endpoints || {}),
    ...Object.keys(cSum.endpoints || {}),
  ]);
  const endpointComparison = [];
  for (const label of endpointLabels) {
    if (label.startsWith('TX_')) continue;
    const bEp = bSum.endpoints?.[label];
    const cEp = cSum.endpoints?.[label];
    if (!bEp || !cEp) continue;
    endpointComparison.push({
      endpoint: label,
      avgMs: calcDelta(bEp.avgMs, cEp.avgMs),
      p95Ms: calcDelta(bEp.p95Ms, cEp.p95Ms),
      p99Ms: calcDelta(bEp.p99Ms, cEp.p99Ms),
      throughputRps: calcDelta(bEp.throughputRps, cEp.throughputRps),
      errorPct: calcDelta(bEp.errorPct, cEp.errorPct),
    });
  }

  return {
    dataSource: 'measured-comparison',
    baseline: {
      runId: baseline.runId,
      scenario: baseline.scenario,
      startedAt: baseline.startedAt,
      workloadKey: baseline.workloadKey || null,
      workloadVersion: baseline.workloadVersion ?? null,
      definitionHash: baseline.executionContract?.workload?.definitionHash || null,
      summary: bSum,
    },
    candidate: {
      runId: candidate.runId,
      scenario: candidate.scenario,
      startedAt: candidate.startedAt,
      workloadKey: candidate.workloadKey || null,
      workloadVersion: candidate.workloadVersion ?? null,
      definitionHash: candidate.executionContract?.workload?.definitionHash || null,
      summary: cSum,
    },
    deltas: {
      avgResponseTimeMs: calcDelta(bSum.avgResponseTimeMs, cSum.avgResponseTimeMs),
      p90ResponseTimeMs: calcDelta(bSum.p90ResponseTimeMs, cSum.p90ResponseTimeMs),
      p95ResponseTimeMs: calcDelta(bSum.p95ResponseTimeMs, cSum.p95ResponseTimeMs),
      p99ResponseTimeMs: calcDelta(bSum.p99ResponseTimeMs, cSum.p99ResponseTimeMs),
      throughputRps: calcDelta(bSum.throughputRps, cSum.throughputRps),
      errorRatePct: calcDelta(bSum.errorRatePct, cSum.errorRatePct),
      totalRequests: calcDelta(bSum.totalRequests, cSum.totalRequests),
    },
    endpoints: endpointComparison.sort((a, b) => Math.abs(b.p95Ms.diff || 0) - Math.abs(a.p95Ms.diff || 0)),
  };
}

async function stopManagedRunAsync(runId, actor = 'dashboard-admin') {
  assertValidRunId(runId);
  if (!isDbPersistenceEnabled()) {
    return stopManagedRun(runId);
  }

  // If currently executing on this worker, use local process cancellation path
  if (managedRuns.has(runId) && !isTerminalState(managedRuns.get(runId).status)) {
    return stopManagedRun(runId);
  }

  // Otherwise check if it is still QUEUED in PostgreSQL and cancel atomically
  const cancelled = await runQueueRepository.cancelQueuedRun(runId, {
    cancelledBy: actor,
    reason: 'Cancelled while queued via API',
  });
  if (cancelled) {
    return runQueueRepository.getRunById(runId);
  }

  const dbRun = await runQueueRepository.getRunById(runId);
  if (!dbRun) {
    throw new NotFoundError(`Managed run '${runId}' not found`);
  }
  return dbRun;
}

function stopManagedRun(runId) {
  assertValidRunId(runId);
  const run = managedRuns.get(runId);
  if (!run) {
    throw new NotFoundError(`Active managed run '${runId}' not found`);
  }
  if (isTerminalState(run.status)) {
    return buildPublicRunRecord(run);
  }

  const control = runtimeControls.get(runId);
  if (control) {
    control.stopRequested = true;
  }

  if (run.status !== RUN_STATES.STOPPING) {
    transitionRunState(run, RUN_STATES.STOPPING, 'Stop requested via API');
  }

  if (control?.handle) {
    control.handle.cancel();
  }

  return buildPublicRunRecord(run);
}

function getActiveStatus() {
  const current = reconcileActiveRunLock();
  if (!current) return { active: false, run: null };
  return {
    active: isActiveState(current.status),
    run: buildPublicRunRecord(current),
  };
}

function waitForRunCompletion(runId) {
  const control = runtimeControls.get(runId);
  return control?.completionPromise || Promise.resolve();
}

function configureExecutorForTesting(overrides = {}) {
  executorAdapterOverrides = { ...overrides };
}

/**
 * Called by backend SIGTERM/SIGINT graceful shutdown: terminates any active JMeter
 * child process, closes ephemeral egress proxies, and deletes temporary credential files.
 * Note: Durable restart recovery across crashes is reserved for P3.
 */
async function cleanupActiveRunsOnShutdown() {
  stopScheduler();
  const tasks = [];
  for (const [runId, control] of runtimeControls.entries()) {
    const run = managedRuns.get(runId);
    if (run && !isTerminalState(run.status)) {
      control.stopRequested = true;
      run.endedAt = new Date().toISOString();
      run.error = 'Backend terminated while JMeter execution was in progress';
      try {
        transitionRunState(run, RUN_STATES.CANCELLED, 'Backend shutdown');
      } catch (_) {
        run.status = RUN_STATES.CANCELLED;
      }
      persistRunMetadata(path.join(getResultsDir(), runId), run);
      if (isDbPersistenceEnabled()) {
        tasks.push(
          runQueueRepository
            .finalizeRun({
              runId,
              status: RUN_STATES.CANCELLED,
              runRecord: run,
              cancellationReason: 'Backend graceful shutdown while run was in progress',
              recoveryStatus: 'GRACEFUL_SHUTDOWN_CANCELLED',
            })
            .catch(() => {})
        );
      }
    }
    if (control.handle?.forceShutdown) {
      tasks.push(control.handle.forceShutdown());
    } else if (control.handle) {
      try {
        control.handle.cancel?.();
        control.handle.cleanupTempFiles?.();
      } catch (_) {
        // Best-effort cleanup
      }
    }
  }
  activeRunId = null;
  await Promise.allSettled(tasks);
}

function resetStateForTesting() {
  stopScheduler();
  for (const control of runtimeControls.values()) {
    try {
      control.handle?.forceShutdown?.();
    } catch (_) {
      // Ignore cleanup errors during test reset
    }
  }
  managedRuns.clear();
  runtimeControls.clear();
  activeRunId = null;
  drainingQueue = false;
  executorAdapterOverrides = {};
}

module.exports = {
  SCENARIO_CATALOG,
  RUN_STATES,
  listRuns,
  listRunsAsync,
  getRunById,
  getRunByIdAsync,
  compareRuns,
  compareRunsAsync,
  startManagedRun,
  startManagedRunAsync,
  stopManagedRun,
  stopManagedRunAsync,
  drainQueueOnce,
  startScheduler,
  stopScheduler,
  getActiveStatus,
  waitForRunCompletion,
  cleanupActiveRunsOnShutdown,
  detectOrphanedProcesses,
  validateHtmlReportDir,
  detectSafetyGuardTripped,
  parseJtlTimeSeries,
  assertValidRunId,
  getResultsDir,
  configureExecutorForTesting,
  resetStateForTesting,
};
