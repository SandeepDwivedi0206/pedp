const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config/env');
const { ValidationError, NotFoundError, AppError } = require('../utils/errors');
const appConfigService = require('./appConfigService');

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

// In-memory active execution state (singleton lock prevents uncontrolled concurrent runs)
const managedRuns = new Map();
let activeRunId = null;

function round(val, digits = 2) {
  const num = Number(val);
  return Number.isFinite(num) ? Number(num.toFixed(digits)) : 0;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return round(sorted[idx]);
}

function assertValidRunId(runId) {
  if (typeof runId !== 'string' || !SAFE_RUN_ID_REGEX.test(runId)) {
    throw new ValidationError('Invalid runId format');
  }
}

function getResultsDir() {
  return config.jmeter.resultsDir;
}

function parseJtlTimeSeries(jtlPath, bucketMs = 2000) {
  if (!fs.existsSync(jtlPath)) return [];
  const raw = fs.readFileSync(jtlPath, 'utf8');
  const lines = raw.trim().split(/\r?\n/);
  if (lines.length < 2) return [];

  const header = lines[0].split(',');
  const idxTs = header.indexOf('timeStamp');
  const idxElapsed = header.indexOf('elapsed');
  const idxLabel = header.indexOf('label');
  const idxSuccess = header.indexOf('success');
  const idxAllThreads = header.indexOf('allThreads');

  if (idxTs === -1 || idxElapsed === -1) return [];

  const buckets = new Map();
  let minTs = Infinity;

  for (let i = 1; i < lines.length; i += 1) {
    const cols = lines[i].split(',');
    if (cols.length <= Math.max(idxTs, idxElapsed)) continue;
    const label = idxLabel >= 0 ? cols[idxLabel] : '';
    // Skip JMeter TransactionController rollups so HTTP metrics aren't double-counted
    if (label.startsWith('TX_')) continue;

    const ts = Number(cols[idxTs]);
    const elapsed = Number(cols[idxElapsed]);
    const success = idxSuccess >= 0 ? cols[idxSuccess] === 'true' : true;
    const threads = idxAllThreads >= 0 ? Number(cols[idxAllThreads]) || 0 : 0;
    if (!Number.isFinite(ts) || !Number.isFinite(elapsed)) continue;

    if (ts < minTs) minTs = ts;
    const bucketKey = Math.floor(ts / bucketMs) * bucketMs;
    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = { ts: bucketKey, durations: [], count: 0, errors: 0, maxThreads: 0 };
      buckets.set(bucketKey, bucket);
    }
    bucket.count += 1;
    if (!success) bucket.errors += 1;
    bucket.durations.push(elapsed);
    if (threads > bucket.maxThreads) bucket.maxThreads = threads;
  }

  return Array.from(buckets.values())
    .sort((a, b) => a.ts - b.ts)
    .map((b) => {
      const avgMs = b.count > 0 ? b.durations.reduce((s, v) => s + v, 0) / b.count : 0;
      return {
        timestamp: new Date(b.ts).toISOString(),
        offsetSec: round((b.ts - minTs) / 1000, 1),
        requests: b.count,
        throughputRps: round(b.count / (bucketMs / 1000)),
        avgResponseTimeMs: round(avgMs),
        p95ResponseTimeMs: percentile(b.durations, 95),
        errorRatePct: b.count > 0 ? round((b.errors / b.count) * 100) : 0,
        activeThreads: b.maxThreads,
      };
    });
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
      const hasHtmlReport = fs.existsSync(path.join(runDir, 'html-report', 'index.html'));
      runs.push({
        ...meta,
        runId: meta.runId || entry.name,
        hasHtmlReport,
        htmlReportUrl: hasHtmlReport ? `/api/tests/runs/${encodeURIComponent(entry.name)}/html-report/index.html` : null,
      });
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
    if (memRun.status === 'queued' || memRun.status === 'running' || !byId.has(id)) {
      byId.set(id, {
        ...memRun,
        abortController: undefined,
      });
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

  if (memRun && (memRun.status === 'queued' || memRun.status === 'running')) {
    return {
      ...memRun,
      abortController: undefined,
      timeSeries: memRun.timeSeries || [],
    };
  }

  if (fs.existsSync(metaPath)) {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const hasHtmlReport = fs.existsSync(path.join(runDir, 'html-report', 'index.html'));
    const timeSeries = parseJtlTimeSeries(path.join(runDir, 'results.jtl'));
    return {
      ...meta,
      runId: meta.runId || runId,
      hasHtmlReport,
      htmlReportUrl: hasHtmlReport ? `/api/tests/runs/${encodeURIComponent(runId)}/html-report/index.html` : null,
      timeSeries,
    };
  }

  if (memRun) {
    return { ...memRun, abortController: undefined };
  }

  throw new NotFoundError(`Test run '${runId}' not found`);
}

function calcDelta(beforeVal, afterVal) {
  const b = Number(beforeVal || 0);
  const a = Number(afterVal || 0);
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
      summary: bSum,
    },
    candidate: {
      runId: candidate.runId,
      scenario: candidate.scenario,
      startedAt: candidate.startedAt,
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
    endpoints: endpointComparison.sort((a, b) => Math.abs(b.p95Ms.diff) - Math.abs(a.p95Ms.diff)),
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

  const users = body.users !== undefined ? Number.parseInt(body.users, 10) : Math.min(20, scenario.defaults.users);
  const rampUp = body.rampUp !== undefined ? Number.parseInt(body.rampUp, 10) : Math.min(5, scenario.defaults.rampUp);
  const duration = body.duration !== undefined ? Number.parseInt(body.duration, 10) : Math.min(30, scenario.defaults.duration);
  const thinkTimeMs = body.thinkTimeMs !== undefined ? Number.parseInt(body.thinkTimeMs, 10) : scenario.defaults.thinkTimeMs;

  const errors = [];
  if (!Number.isInteger(users) || users < 1 || users > 100) {
    errors.push('users must be an integer between 1 and 100 for interactive dashboard runs (use Docker JMeter CLI for up to 200+ VUs)');
  }
  if (!Number.isInteger(rampUp) || rampUp < 1 || rampUp > 120) {
    errors.push('rampUp must be an integer between 1 and 120 seconds');
  }
  if (!Number.isInteger(duration) || duration < 5 || duration > 300) {
    errors.push('duration must be an integer between 5 and 300 seconds for interactive dashboard runs');
  }
  if (!Number.isInteger(thinkTimeMs) || thinkTimeMs < 0 || thinkTimeMs > 5000) {
    errors.push('thinkTimeMs must be an integer between 0 and 5000 ms');
  }

  if (errors.length > 0) {
    throw new ValidationError('Invalid test execution parameters', errors);
  }

  const workload = body.workload && typeof body.workload === 'object' ? body.workload : {};
  const weights = {
    claimRead: Number.isFinite(Number(workload.claimRead)) ? Math.max(0, Number(workload.claimRead)) : scenario.weights.claimRead,
    claimWrite: Number.isFinite(Number(workload.claimWrite)) ? Math.max(0, Number(workload.claimWrite)) : scenario.weights.claimWrite,
    paymentRead: Number.isFinite(Number(workload.paymentRead)) ? Math.max(0, Number(workload.paymentRead)) : scenario.weights.paymentRead,
    paymentWrite: Number.isFinite(Number(workload.paymentWrite)) ? Math.max(0, Number(workload.paymentWrite)) : scenario.weights.paymentWrite,
    financialReport: Number.isFinite(Number(workload.financialReport)) ? Math.max(0, Number(workload.financialReport)) : scenario.weights.financialReport,
  };

  const appId = body.appId ? String(body.appId).trim() : 'sample-billing';
  const targetApp = appConfigService.getAppById(appId);

  return { scenario, users, rampUp, duration, thinkTimeMs, weights, targetApp };
}

function pickCustomEndpoint(endpoints) {
  const valid = (endpoints || []).filter((e) => e.weight > 0);
  if (valid.length === 0) return endpoints[0];
  const total = valid.reduce((sum, e) => sum + e.weight, 0);
  let r = Math.random() * total;
  for (const ep of valid) {
    r -= ep.weight;
    if (r <= 0) return ep;
  }
  return valid[0];
}

async function executeCustomAppStep(targetApp, headers, signal) {
  const ep = pickCustomEndpoint(targetApp.endpoints);
  const url = `${targetApp.baseUrl}${ep.path}`;
  const reqHeaders = {
    ...headers,
    ...(targetApp.headers || {}),
  };
  const fetchOpts = {
    method: ep.method,
    headers: reqHeaders,
    signal,
  };
  if (ep.body !== undefined && ['POST', 'PUT', 'PATCH'].includes(ep.method)) {
    fetchOpts.body = JSON.stringify(ep.body);
  }
  const res = await fetch(url, fetchOpts);
  const text = await res.text();
  return {
    label: ep.label || `${ep.method} ${ep.path}`,
    status: res.status,
    ok: res.ok,
    bytes: text.length,
  };
}

function pickWorkloadOp(weights) {
  const entries = [
    ['claimRead', weights.claimRead],
    ['claimWrite', weights.claimWrite],
    ['paymentRead', weights.paymentRead],
    ['paymentWrite', weights.paymentWrite],
    ['financialReport', weights.financialReport],
  ].filter(([, w]) => w > 0);

  if (entries.length === 0) return 'claimRead';
  const total = entries.reduce((sum, [, w]) => sum + w, 0);
  let r = Math.random() * total;
  for (const [op, w] of entries) {
    r -= w;
    if (r <= 0) return op;
  }
  return entries[0][0];
}

async function executeWorkloadStep(op, baseUrl, headers, signal) {
  const claimNum = String(1 + Math.floor(Math.random() * 10000)).padStart(6, '0');
  const claimId = `CLM-SYN-${claimNum}`;
  const page = 1 + Math.floor(Math.random() * 5);

  if (op === 'claimRead') {
    const useDetail = Math.random() < 0.5;
    const url = useDetail
      ? `${baseUrl}/api/claims/${claimId}`
      : `${baseUrl}/api/claims?page=${page}&limit=20&sortBy=submissionDate&sortOrder=desc`;
    const label = useDetail ? 'GET /api/claims/:id (Detail Lookup)' : 'GET /api/claims (Paginated Filter)';
    const res = await fetch(url, { headers, signal });
    const text = await res.text();
    return { label, status: res.status, ok: res.ok, bytes: text.length };
  }

  if (op === 'claimWrite') {
    const payload = {
      accountId: `ACC-SYN-${String(1 + Math.floor(Math.random() * 500)).padStart(4, '0')}`,
      funderId: `FND-SYN-${String(1 + Math.floor(Math.random() * 20)).padStart(2, '0')}`,
      providerId: `PRV-SYN-${String(1 + Math.floor(Math.random() * 100)).padStart(3, '0')}`,
      billingCode: `BILL-${1001 + Math.floor(Math.random() * 50)}`,
      claimAmount: Number((150 + Math.random() * 2500).toFixed(2)),
      claimStatus: 'SUBMITTED',
      submissionDate: '2025-12-01',
    };
    const res = await fetch(`${baseUrl}/api/claims`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal,
    });
    const text = await res.text();
    return { label: 'POST /api/claims', status: res.status, ok: res.status === 201, bytes: text.length };
  }

  if (op === 'paymentRead') {
    const res = await fetch(`${baseUrl}/api/payments?page=${page}&limit=20`, { headers, signal });
    const text = await res.text();
    return { label: 'GET /api/payments (Paginated)', status: res.status, ok: res.ok, bytes: text.length };
  }

  if (op === 'paymentWrite') {
    const createRes = await fetch(`${baseUrl}/api/claims`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        accountId: 'ACC-SYN-0001',
        funderId: 'FND-SYN-01',
        providerId: 'PRV-SYN-001',
        billingCode: 'BILL-1001',
        claimAmount: 500,
        claimStatus: 'APPROVED',
        submissionDate: '2025-12-01',
      }),
      signal,
    });
    const createdJson = await createRes.json().catch(() => null);
    const createdId = createdJson?.data?.claimId;
    if (!createRes.ok || !createdId) {
      return { label: 'POST /api/payments', status: createRes.status, ok: false, bytes: 0 };
    }
    const payRes = await fetch(`${baseUrl}/api/payments`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        claimId: createdId,
        paymentAmount: 250,
        paymentStatus: 'COMPLETED',
        paymentDate: '2025-12-02',
      }),
      signal,
    });
    const text = await payRes.text();
    return { label: 'POST /api/payments', status: payRes.status, ok: payRes.status === 201, bytes: text.length };
  }

  const res = await fetch(`${baseUrl}/api/reports/financial?fromDate=2025-06-01&toDate=2025-12-15`, {
    headers,
    signal,
  });
  const text = await res.text();
  return { label: 'GET /api/reports/financial', status: res.status, ok: res.ok, bytes: text.length };
}

function buildSummaryFromSamples(samples, elapsedSec) {
  const totalRequests = samples.length;
  const errorCount = samples.filter((s) => !s.ok).length;
  const allDurations = samples.map((s) => s.elapsed);
  const avgMs = totalRequests > 0 ? allDurations.reduce((a, b) => a + b, 0) / totalRequests : 0;

  const byLabel = new Map();
  for (const s of samples) {
    let ep = byLabel.get(s.label);
    if (!ep) {
      ep = { durations: [], errors: 0 };
      byLabel.set(s.label, ep);
    }
    ep.durations.push(s.elapsed);
    if (!s.ok) ep.errors += 1;
  }

  const endpoints = {};
  for (const [label, ep] of byLabel.entries()) {
    const count = ep.durations.length;
    const sum = ep.durations.reduce((a, b) => a + b, 0);
    endpoints[label] = {
      samples: count,
      errors: ep.errors,
      errorPct: count > 0 ? round((ep.errors / count) * 100) : 0,
      avgMs: count > 0 ? round(sum / count) : 0,
      minMs: count > 0 ? round(Math.min(...ep.durations)) : 0,
      maxMs: count > 0 ? round(Math.max(...ep.durations)) : 0,
      p90Ms: percentile(ep.durations, 90),
      p95Ms: percentile(ep.durations, 95),
      p99Ms: percentile(ep.durations, 99),
      throughputRps: elapsedSec > 0 ? round(count / elapsedSec) : 0,
    };
  }

  return {
    totalRequests,
    errorCount,
    errorRatePct: totalRequests > 0 ? round((errorCount / totalRequests) * 100) : 0,
    avgResponseTimeMs: round(avgMs),
    minResponseTimeMs: allDurations.length ? round(Math.min(...allDurations)) : 0,
    maxResponseTimeMs: allDurations.length ? round(Math.max(...allDurations)) : 0,
    p90ResponseTimeMs: percentile(allDurations, 90),
    p95ResponseTimeMs: percentile(allDurations, 95),
    p99ResponseTimeMs: percentile(allDurations, 99),
    throughputRps: elapsedSec > 0 ? round(totalRequests / elapsedSec) : 0,
    endpoints,
  };
}

function startManagedRun(rawInput) {
  if (activeRunId) {
    const current = managedRuns.get(activeRunId);
    if (current && (current.status === 'queued' || current.status === 'running')) {
      throw new AppError(
        `A test run (${activeRunId}) is already ${current.status}. Stop it or wait for completion before starting another.`,
        409,
        'RunAlreadyActive'
      );
    }
  }

  const params = validateStartRunInput(rawInput);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const rand = crypto.randomBytes(3).toString('hex');
  const runId = `${params.scenario.id}-${stamp}-${rand}`;
  const abortController = new AbortController();

  const runRecord = {
    runId,
    scenario: params.scenario.id,
    testType: params.scenario.testType,
    planFile: params.scenario.planFile,
    appId: params.targetApp.id,
    applicationName: params.targetApp.name,
    target: params.targetApp.baseUrl,
    datadogMode: config.datadog.mode,
    executor: 'dashboard-load-runner',
    dataSource: 'measured-live-execution',
    status: 'queued',
    startedAt: new Date().toISOString(),
    endedAt: null,
    elapsedSeconds: 0,
    config: {
      users: params.users,
      rampUp: params.rampUp,
      duration: params.duration,
      thinkTimeMs: params.thinkTimeMs,
      weights: params.weights,
    },
    progress: {
      activeUsers: 0,
      completedRequests: 0,
      errorCount: 0,
      percentComplete: 0,
    },
    summary: null,
    hasHtmlReport: false,
    htmlReportUrl: null,
    abortController,
  };

  managedRuns.set(runId, runRecord);
  activeRunId = runId;

  // Launch asynchronous controlled load execution (zero shell execution!)
  setImmediate(async () => {
    const samples = [];
    const startMs = Date.now();
    const endDeadlineMs = startMs + params.duration * 1000;
    runRecord.status = 'running';

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-PEDP-Scenario': params.scenario.id,
      'X-PEDP-Test-Type': params.scenario.testType,
      'X-PEDP-Run-Id': runId,
    };

    const workers = [];
    let currentActiveUsers = 0;

    const targetApp = params.targetApp;
    const isCustomApp = targetApp && !targetApp.builtIn;

    for (let u = 0; u < params.users; u += 1) {
      const startDelayMs = params.users > 1 ? Math.floor((u / params.users) * params.rampUp * 1000) : 0;
      workers.push(
        (async () => {
          if (startDelayMs > 0) {
            await new Promise((r) => setTimeout(r, startDelayMs));
          }
          if (abortController.signal.aborted || Date.now() >= endDeadlineMs) return;

          currentActiveUsers += 1;
          runRecord.progress.activeUsers = currentActiveUsers;

          try {
            while (!abortController.signal.aborted && Date.now() < endDeadlineMs) {
              const op = isCustomApp ? 'custom-app' : pickWorkloadOp(params.weights);
              const reqStart = Date.now();
              try {
                const res = isCustomApp
                  ? await executeCustomAppStep(targetApp, headers, abortController.signal)
                  : await executeWorkloadStep(
                      op,
                      config.jmeter.internalTargetUrl,
                      headers,
                      abortController.signal
                    );
                const elapsed = Date.now() - reqStart;
                samples.push({
                  ts: reqStart,
                  elapsed,
                  label: res.label,
                  code: res.status,
                  ok: res.ok,
                  bytes: res.bytes,
                  threads: currentActiveUsers,
                });
                runRecord.progress.completedRequests = samples.length;
                if (!res.ok) runRecord.progress.errorCount += 1;
              } catch (err) {
                if (abortController.signal.aborted) break;
                const elapsed = Date.now() - reqStart;
                samples.push({
                  ts: reqStart,
                  elapsed,
                  label: op,
                  code: 0,
                  ok: false,
                  bytes: 0,
                  threads: currentActiveUsers,
                });
                runRecord.progress.completedRequests = samples.length;
                runRecord.progress.errorCount += 1;
              }

              runRecord.elapsedSeconds = Math.floor((Date.now() - startMs) / 1000);
              runRecord.progress.percentComplete = Math.min(
                99,
                Math.round(((Date.now() - startMs) / (params.duration * 1000)) * 100)
              );

              if (params.thinkTimeMs > 0 && !abortController.signal.aborted) {
                const sleepMs = Math.min(params.thinkTimeMs, Math.max(0, endDeadlineMs - Date.now()));
                if (sleepMs > 0) {
                  await new Promise((r) => setTimeout(r, sleepMs));
                }
              }
            }
          } finally {
            currentActiveUsers = Math.max(0, currentActiveUsers - 1);
            runRecord.progress.activeUsers = currentActiveUsers;
          }
        })()
      );
    }

    try {
      await Promise.all(workers);
      const elapsedSec = Math.max(0.5, (Date.now() - startMs) / 1000);
      runRecord.endedAt = new Date().toISOString();
      runRecord.elapsedSeconds = round(elapsedSec, 1);
      runRecord.progress.percentComplete = 100;
      runRecord.progress.activeUsers = 0;
      runRecord.status = abortController.signal.aborted ? 'cancelled' : 'completed';
      runRecord.summary = buildSummaryFromSamples(samples, elapsedSec);

      // Persist standard JTL + run-metadata.json alongside JMeter runs
      try {
        const runDir = path.join(getResultsDir(), runId);
        fs.mkdirSync(runDir, { recursive: true });
        const jtlLines = [
          'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect',
        ];
        for (const s of samples) {
          jtlLines.push(
            `${s.ts},${s.elapsed},${s.label},${s.code},,dashboard-vu,text,${s.ok},,${s.bytes},0,${s.threads},${s.threads},,${s.elapsed},0,0`
          );
        }
        fs.writeFileSync(path.join(runDir, 'results.jtl'), `${jtlLines.join('\n')}\n`, 'utf8');
        const persisted = { ...runRecord, abortController: undefined };
        fs.writeFileSync(
          path.join(runDir, 'run-metadata.json'),
          JSON.stringify(persisted, null, 2),
          'utf8'
        );
      } catch (persistErr) {
        console.warn('[pedp-tests] Could not persist dashboard run artifacts:', persistErr.message);
      }
    } catch (err) {
      runRecord.endedAt = new Date().toISOString();
      runRecord.status = 'failed';
      runRecord.error = err.message;
    } finally {
      if (activeRunId === runId) {
        activeRunId = null;
      }
    }
  });

  return { ...runRecord, abortController: undefined };
}

function stopManagedRun(runId) {
  assertValidRunId(runId);
  const run = managedRuns.get(runId);
  if (!run) {
    throw new NotFoundError(`Active managed run '${runId}' not found`);
  }
  if (run.status !== 'running' && run.status !== 'queued') {
    return { ...run, abortController: undefined };
  }
  run.abortController.abort();
  run.status = 'cancelled';
  return { ...run, abortController: undefined };
}

function getActiveStatus() {
  if (!activeRunId) return { active: false, run: null };
  const run = managedRuns.get(activeRunId);
  if (!run) return { active: false, run: null };
  return {
    active: run.status === 'queued' || run.status === 'running',
    run: { ...run, abortController: undefined },
  };
}

module.exports = {
  SCENARIO_CATALOG,
  listRuns,
  getRunById,
  compareRuns,
  startManagedRun,
  stopManagedRun,
  getActiveStatus,
  parseJtlTimeSeries,
  assertValidRunId,
  getResultsDir,
};
