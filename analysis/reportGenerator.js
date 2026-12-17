#!/usr/bin/env node
/**
 * PEDP Automated Executive Performance Report Generator (Module 8)
 *
 * Generates HTML, JSON, and CSV performance reports containing all 14 required
 * executive sections:
 *   1. Test objective              8. Throughput
 *   2. Test environment            9. Error rate
 *   3. Workload configuration     10. API-wise performance
 *   4. Total requests             11. Infrastructure utilization
 *   5. Concurrent users           12. Bottleneck findings
 *   6. Average response time      13. Before-and-after comparison
 *   7. P90/P95/P99 response times 14. Recommendations
 *
 * CLI Usage:
 *   node analysis/reportGenerator.js --run-dir jmeter/results/<runId> [--baseline-dir jmeter/results/<baseId>] --out reports/<runId>
 */

const fs = require('fs');
const path = require('path');
const { analyzePerformance } = require('./analyzer');
const { buildRuleOnlyNarrative, generateNarrative } = require('./narrative');
const { parseJtlFile, normalizeSummary, MEASUREMENT_UNITS } = require('./jtlNormalizer');

const SCENARIO_OBJECTIVES = {
  smoke: 'Verify functional availability, HTTP response contracts, and baseline responsiveness across all Sample Billing API endpoints under minimal concurrency (1–5 VUs).',
  load: 'Measure steady-state API latency (Avg/P90/P95/P99), throughput, and error rate under expected production-like billing traffic (50 VUs target).',
  stress: 'Progressively ramp concurrency from 50 to 200 VUs to identify system capacity limits and breaking points while enforcing automated safety stop thresholds.',
  spike: 'Inject a rapid concurrency burst over steady baseline traffic to evaluate surge resilience and post-spike latency recovery behavior.',
  endurance: 'Validate long-duration stability over a controlled soak window to detect memory leaks, connection pool drift, and progressive latency degradation.',
  'billing-workflow': 'Evaluate realistic weighted billing operations spanning claim lookup, claim creation/updates, transactional payment processing, and financial report aggregations.',
};

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function csvCell(val) {
  const s = String(val ?? '');
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function formatMetric(val, suffix = '') {
  if (val === null || val === undefined) return 'N/A';
  return suffix ? `${val}${suffix}` : String(val);
}

function buildReportModel({ run, analysis, comparison = null, infraSnapshot = null, narrative = null }) {
  const summary = run.summary ? normalizeSummary(run.summary) : {};
  const exec = narrative || buildRuleOnlyNarrative(analysis, run);
  const httpEndpoints = Object.entries(summary.endpoints || {})
    .filter(([label]) => !label.startsWith('TX_'))
    .map(([endpoint, ep]) => ({ endpoint, ...ep }))
    .sort((a, b) => (b.p95Ms ?? -1) - (a.p95Ms ?? -1));

  const peakUsers =
    summary.peakConcurrentUsers ??
    analysis.metricsEvaluated?.peakConcurrentUsers ??
    run.config?.users ??
    null;

  return {
    reportVersion: '1.0.0',
    generatedAt: new Date().toISOString(),
    dataSource: run.dataSource || 'measured-jmeter-jtl',
    verdict: analysis.verdict,
    units: summary.units || run.units || MEASUREMENT_UNITS,
    sections: {
      executiveSummary: {
        mode: exec.mode,
        text: exec.text,
        model: exec.model,
        fallbackReason: exec.fallbackReason,
        validation: { ok: exec.validation.ok, issues: exec.validation.issues },
        factSheet: exec.facts,
      },
      testObjective:
        SCENARIO_OBJECTIVES[run.scenario] ||
        `Evaluate measured performance characteristics for scenario '${run.scenario}' against the isolated PEDP Sample Billing API.`,
      testEnvironment: {
        platform: 'Performance Engineering Demo Platform (PEDP)',
        application: run.applicationName || 'Sample Billing REST API (Node.js + Express + PostgreSQL 16)',
        targetUrl: run.target || 'http://backend:3001',
        datadogMode: run.datadogMode || 'local-fallback',
        executor: run.executor || 'apache-jmeter-5.6.3',
        dataSafety: '100% synthetic fabricated dataset (zero real patient/client data)',
      },
      workloadConfiguration: {
        runId: run.runId,
        scenario: run.scenario,
        testType: run.testType || 'load',
        planFile: run.planFile || '',
        status: run.status || null,
        startedAt: run.startedAt || null,
        endedAt: run.endedAt || null,
        elapsedSeconds: run.elapsedSeconds ?? null,
        config: run.config || null,
      },
      artifacts: {
        jtl: run.artifacts?.jtl || 'results.jtl',
        htmlReport: run.artifacts?.htmlReport || (run.hasHtmlReport ? 'html-report/index.html' : null),
        htmlReportUrl: run.htmlReportUrl || null,
        statisticsJson: run.artifacts?.statisticsJson || null,
        log: run.artifacts?.log || 'jmeter.log',
      },
      kpis: {
        totalRequests: summary.totalRequests ?? null,
        concurrentUsers: peakUsers,
        avgResponseTimeMs: summary.avgResponseTimeMs ?? null,
        minResponseTimeMs: summary.minResponseTimeMs ?? null,
        maxResponseTimeMs: summary.maxResponseTimeMs ?? null,
        p90ResponseTimeMs: summary.p90ResponseTimeMs ?? null,
        p95ResponseTimeMs: summary.p95ResponseTimeMs ?? null,
        p99ResponseTimeMs: summary.p99ResponseTimeMs ?? null,
        throughputRps: summary.throughputRps ?? null,
        receivedKBPerSec: summary.receivedKBPerSec ?? null,
        sentKBPerSec: summary.sentKBPerSec ?? null,
        errorCount: summary.errorCount ?? null,
        errorRatePct: summary.errorRatePct ?? null,
      },
      apiPerformance: httpEndpoints,
      infrastructureUtilization: infraSnapshot || {
        telemetryScope: 'unavailable',
        note: 'Run-scoped infrastructure telemetry was not recorded for this execution. Live system metrics are intentionally excluded from historical reports.',
      },
      thresholds: analysis.thresholds,
      requirementVerdicts: analysis.requirementVerdicts || [],
      bottleneckFindings: analysis.findings,
      baselineRegression: analysis.baselineComparison || null,
      beforeAfterComparison: comparison,
      recommendations: analysis.recommendations,
    },
  };
}

function renderCsvReport(reportModel) {
  const k = reportModel.sections.kpis;
  const rows = [
    [
      'RunId',
      'Scenario',
      'Verdict',
      'Endpoint',
      'Requests',
      'Errors',
      'ErrorRatePct',
      'AvgMs',
      'MinMs',
      'MaxMs',
      'P90Ms',
      'P95Ms',
      'P99Ms',
      'ThroughputRps',
    ],
    [
      reportModel.sections.workloadConfiguration.runId,
      reportModel.sections.workloadConfiguration.scenario,
      reportModel.verdict,
      'TOTAL',
      k.totalRequests,
      k.errorCount,
      k.errorRatePct,
      k.avgResponseTimeMs,
      k.minResponseTimeMs,
      k.maxResponseTimeMs,
      k.p90ResponseTimeMs,
      k.p95ResponseTimeMs,
      k.p99ResponseTimeMs,
      k.throughputRps,
    ],
  ];

  for (const ep of reportModel.sections.apiPerformance) {
    rows.push([
      reportModel.sections.workloadConfiguration.runId,
      reportModel.sections.workloadConfiguration.scenario,
      reportModel.verdict,
      ep.endpoint,
      ep.samples,
      ep.errors,
      ep.errorPct,
      ep.avgMs,
      ep.minMs,
      ep.maxMs,
      ep.p90Ms,
      ep.p95Ms,
      ep.p99Ms,
      ep.throughputRps,
    ]);
  }

  if (reportModel.sections.beforeAfterComparison) {
    const cmp = reportModel.sections.beforeAfterComparison;
    rows.push([]);
    rows.push(['ComparisonMetric', 'BaselineRun', 'CandidateRun', 'Before', 'After', 'Diff', 'PercentChange']);
    for (const [metric, delta] of Object.entries(cmp.deltas)) {
      rows.push([
        metric,
        cmp.baseline.runId,
        cmp.candidate.runId,
        delta.before,
        delta.after,
        delta.diff,
        `${delta.percentChange}%`,
      ]);
    }
  }

  const requirements = reportModel.sections.requirementVerdicts || [];
  if (requirements.length > 0) {
    rows.push([]);
    rows.push(['RequirementId', 'Description', 'Scope', 'Metric', 'Operator', 'Target', 'Measured', 'GapPct', 'Verdict']);
    for (const v of requirements) {
      rows.push([v.id, v.description, v.scope, v.metric, v.operator, v.target, v.measured, v.gapPct, v.verdict]);
    }
  }

  return `${rows.map((r) => r.map(csvCell).join(',')).join('\n')}\n`;
}

function renderRequirementTable(verdicts = []) {
  if (verdicts.length === 0) {
    return '<p class="muted">No requirements supplied for this report. Pass <code>requirements</code> with the export or analysis request to evaluate SLA compliance.</p>';
  }

  const rows = verdicts
    .map((v) => {
      const color = v.verdict === 'PASS' ? '#16a34a' : v.verdict === 'FAIL' ? '#dc2626' : '#64748b';
      const label = v.verdict.replace('_', ' ');
      return `
        <tr>
          <td><strong>${escapeHtml(v.id)}</strong>${v.source ? `<div class="muted">Source: ${escapeHtml(v.source)}</div>` : ''}</td>
          <td>${escapeHtml(v.description)}</td>
          <td>${escapeHtml(v.scope)}</td>
          <td><code>${escapeHtml(v.metric)}</code></td>
          <td>${escapeHtml(v.operator)} ${escapeHtml(v.target)}</td>
          <td>${v.measured === null ? 'N/A' : escapeHtml(v.measured)}</td>
          <td>${v.gapPct === null ? '&mdash;' : `${escapeHtml(v.gapPct)}%`}</td>
          <td><strong style="color: ${color};">${escapeHtml(label)}</strong></td>
        </tr>`;
    })
    .join('');

  return `<table>
      <thead><tr><th>ID</th><th>Requirement</th><th>Scope</th><th>Metric</th><th>Target</th><th>Measured</th><th>Gap</th><th>Verdict</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

function renderBaselineRegressionHtml(regression) {
  if (!regression) return '';
  if (!regression.comparable) {
    return `<p class="muted">${escapeHtml(regression.comparabilityNote)}</p>`;
  }
  if (regression.regressions.length === 0) {
    return `<p><strong>Regression check:</strong> no metric breached the ${escapeHtml(regression.tolerancePct)}% tolerance versus baseline <code>${escapeHtml(regression.baselineRunId)}</code>.</p>`;
  }
  const items = regression.regressions
    .map((r) => `<li>${escapeHtml(r.metric)}: ${escapeHtml(r.baseline)} &rarr; ${escapeHtml(r.current)} (${escapeHtml(r.changeText)})</li>`)
    .join('');
  return `<p><strong>Regression check</strong> (tolerance ${escapeHtml(regression.tolerancePct)}%, baseline <code>${escapeHtml(regression.baselineRunId)}</code>): regressions detected</p><ul>${items}</ul>`;
}

function renderExecutiveSummaryHtml(exec) {
  const modeLabel =
    exec.mode === 'llm'
      ? `LLM-written, validated against ${exec.factSheet.length} measured facts${exec.model ? ` (${escapeHtml(exec.model)})` : ''}`
      : 'Rule-based summary (built only from measured facts)';
  const note = exec.fallbackReason
    ? `<p class="muted">Note: ${escapeHtml(exec.fallbackReason)}</p>`
    : '';
  return `<div class="finding" style="border-left: 4px solid #2563eb;">
      <div class="finding-head"><strong>${escapeHtml(modeLabel)}</strong></div>
      <p>${escapeHtml(exec.text)}</p>
      ${note}
    </div>`;
}

function renderHtmlReport(reportModel) {
  const s = reportModel.sections;
  const k = s.kpis;
  const verdictColor =
    reportModel.verdict === 'PASS'
      ? '#16a34a'
      : reportModel.verdict === 'WARN'
        ? '#d97706'
        : '#dc2626';

  const endpointRows = s.apiPerformance.length
    ? s.apiPerformance
        .map(
          (ep) => `
        <tr>
          <td><strong>${escapeHtml(ep.endpoint)}</strong></td>
          <td>${ep.samples}</td>
          <td>${ep.errors}</td>
          <td>${ep.errorPct}%</td>
          <td>${ep.avgMs} ms</td>
          <td>${ep.p90Ms} ms</td>
          <td><strong>${ep.p95Ms} ms</strong></td>
          <td>${ep.p99Ms} ms</td>
          <td>${ep.throughputRps} req/s</td>
        </tr>`
        )
        .join('')
    : '<tr><td colspan="9">No endpoint rows recorded.</td></tr>';

  const findingCards = s.bottleneckFindings
    .map((f) => {
      const border =
        f.severity === 'critical'
          ? '#dc2626'
          : f.severity === 'warning'
            ? '#d97706'
            : '#16a34a';
      return `
      <div class="finding" style="border-left: 4px solid ${border};">
        <div class="finding-head">
          <strong>[${escapeHtml(f.severity.toUpperCase())}] ${escapeHtml(f.title)}</strong>
          <span class="tag">${escapeHtml(f.category)} · ${escapeHtml(f.evidenceType)}</span>
        </div>
        <p><strong>Measured:</strong> ${escapeHtml(f.observedMeasurement)}</p>
        <p><strong>Threshold:</strong> ${escapeHtml(f.threshold)}</p>
        ${f.hypothesis ? `<p class="hyp">${escapeHtml(f.hypothesis)}</p>` : ''}
        <p class="verify"><strong>Next Verification:</strong> ${escapeHtml(f.recommendedVerification)}</p>
      </div>`;
    })
    .join('');

  const infra = s.infrastructureUtilization;
  const infraHtml = infra.note
    ? `<p class="muted">${escapeHtml(infra.note)}</p>`
    : `
      <table>
        <thead><tr><th>Metric</th><th>Measured Value</th></tr></thead>
        <tbody>
          <tr><td>Node.js Process CPU Utilization</td><td>${escapeHtml(infra.cpuPercent ?? 'N/A')}%</td></tr>
          <tr><td>Host / Container Memory Utilization</td><td>${escapeHtml(infra.memoryUsedPercent ?? 'N/A')}%</td></tr>
          <tr><td>Node.js Process RSS / Heap Used</td><td>${escapeHtml(infra.rssMb ?? 'N/A')} MB / ${escapeHtml(infra.heapUsedMb ?? 'N/A')} MB</td></tr>
          <tr><td>PostgreSQL Query P95 / Avg</td><td>${escapeHtml(infra.dbP95QueryMs ?? 'N/A')} ms / ${escapeHtml(infra.dbAvgQueryMs ?? 'N/A')} ms</td></tr>
          <tr><td>PostgreSQL Pool (Total / Idle / Waiting)</td><td>${escapeHtml(infra.dbPoolTotalCount ?? 0)} / ${escapeHtml(infra.dbPoolIdleCount ?? 0)} / ${escapeHtml(infra.dbPoolWaitingCount ?? 0)}</td></tr>
        </tbody>
      </table>`;

  let compareHtml = '<p class="muted">No baseline execution selected for comparison in this report.</p>';
  if (s.beforeAfterComparison) {
    const cmp = s.beforeAfterComparison;
    const rows = [
      ['Average Response Time (ms)', cmp.deltas.avgResponseTimeMs],
      ['P90 Response Time (ms)', cmp.deltas.p90ResponseTimeMs],
      ['P95 Response Time (ms)', cmp.deltas.p95ResponseTimeMs],
      ['P99 Response Time (ms)', cmp.deltas.p99ResponseTimeMs],
      ['Throughput (req/s)', cmp.deltas.throughputRps],
      ['Error Rate (%)', cmp.deltas.errorRatePct],
      ['Total Requests', cmp.deltas.totalRequests],
    ]
      .filter(([, d]) => Boolean(d))
      .map(
        ([label, d]) => `
        <tr>
          <td>${escapeHtml(label)}</td>
          <td>${d.before}</td>
          <td>${d.after}</td>
          <td><strong>${d.diff > 0 ? '+' : ''}${d.diff} (${d.percentChange > 0 ? '+' : ''}${d.percentChange}%)</strong></td>
        </tr>`
      )
      .join('');
    compareHtml = `
      <p>Comparing Baseline <code>${escapeHtml(cmp.baseline.runId)}</code> (${escapeHtml(cmp.baseline.scenario)}) vs Candidate <code>${escapeHtml(cmp.candidate.runId)}</code> (${escapeHtml(cmp.candidate.scenario)}):</p>
      <table>
        <thead><tr><th>Metric</th><th>Baseline (Before)</th><th>Candidate (After)</th><th>Measured Delta</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>`;
  }

  const recsHtml = s.recommendations.map((r) => `<li>${escapeHtml(r)}</li>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>PEDP Performance Report — ${escapeHtml(s.workloadConfiguration.runId)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #0f172a; background: #f8fafc; margin: 0; padding: 28px; line-height: 1.5; }
    .container { max-width: 1120px; margin: 0 auto; background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 32px; box-shadow: 0 2px 12px rgba(15,23,42,0.06); }
    .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #e2e8f0; padding-bottom: 18px; margin-bottom: 24px; gap: 16px; flex-wrap: wrap; }
    h1 { margin: 0 0 6px; font-size: 22px; color: #0f172a; }
    h2 { font-size: 16px; color: #1e293b; border-bottom: 1px solid #e2e8f0; padding-bottom: 6px; margin-top: 26px; }
    .verdict { padding: 8px 16px; border-radius: 999px; color: #fff; font-weight: 700; font-size: 14px; background: ${verdictColor}; }
    .meta { font-size: 13px; color: #475569; }
    .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin: 16px 0; }
    .kpi { background: #f1f5f9; border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px; }
    .kpi-label { font-size: 11px; text-transform: uppercase; color: #64748b; font-weight: 700; letter-spacing: 0.04em; }
    .kpi-val { font-size: 22px; font-weight: 800; color: #0f172a; margin-top: 4px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 10px; }
    th, td { border: 1px solid #e2e8f0; padding: 8px 10px; text-align: left; }
    th { background: #f1f5f9; font-size: 11px; text-transform: uppercase; color: #475569; }
    .finding { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px 14px; margin-bottom: 10px; font-size: 13px; }
    .finding-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; }
    .finding p { margin: 4px 0; }
    .tag { font-size: 11px; background: #e2e8f0; color: #334155; padding: 2px 8px; border-radius: 999px; font-weight: 600; }
    .hyp { color: #7c2d12; background: #fff7ed; padding: 6px 8px; border-radius: 6px; }
    .verify { color: #334155; }
    .muted { color: #64748b; font-size: 13px; }
    code { background: #f1f5f9; padding: 2px 5px; border-radius: 4px; font-size: 12px; }
    @media print { body { background: #fff; padding: 0; } .container { border: none; box-shadow: none; } }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div>
        <h1>Performance Engineering Executive Report</h1>
        <div class="meta">
          Run ID: <code>${escapeHtml(s.workloadConfiguration.runId)}</code> ·
          Scenario: <strong>${escapeHtml(s.workloadConfiguration.scenario)}</strong> ·
          Data Source: <code>${escapeHtml(reportModel.dataSource)}</code> ·
          Generated: ${escapeHtml(reportModel.generatedAt)}
        </div>
      </div>
      <div class="verdict">VERDICT: ${escapeHtml(reportModel.verdict)}</div>
    </div>

    <h2>Executive Summary</h2>
    ${renderExecutiveSummaryHtml(s.executiveSummary)}

    <h2>1. Test Objective</h2>
    <p>${escapeHtml(s.testObjective)}</p>

    <h2>2. Test Environment</h2>
    <table>
      <tbody>
        <tr><th>Platform</th><td>${escapeHtml(s.testEnvironment.platform)}</td><th>Target URL</th><td><code>${escapeHtml(s.testEnvironment.targetUrl)}</code></td></tr>
        <tr><th>Application</th><td>${escapeHtml(s.testEnvironment.application)}</td><th>Observability Mode</th><td>${escapeHtml(s.testEnvironment.datadogMode)}</td></tr>
        <tr><th>Load Executor</th><td>${escapeHtml(s.testEnvironment.executor)}</td><th>Data Safety</th><td>${escapeHtml(s.testEnvironment.dataSafety)}</td></tr>
      </tbody>
    </table>

    <h2>3. Workload Configuration &amp; Artifacts</h2>
    <table>
      <tbody>
        <tr><th>Scenario / Type</th><td>${escapeHtml(s.workloadConfiguration.scenario)} (${escapeHtml(s.workloadConfiguration.testType)})</td><th>Test Plan</th><td><code>${escapeHtml(s.workloadConfiguration.planFile || 'N/A')}</code></td></tr>
        <tr><th>Started At</th><td>${escapeHtml(s.workloadConfiguration.startedAt || 'N/A')}</td><th>Ended At</th><td>${escapeHtml(s.workloadConfiguration.endedAt || 'N/A')}</td></tr>
        <tr><th>Elapsed Duration</th><td>${escapeHtml(s.workloadConfiguration.elapsedSeconds ?? 'N/A')} sec</td><th>Configured Params</th><td><code>${escapeHtml(s.workloadConfiguration.config ? JSON.stringify(s.workloadConfiguration.config) : 'JMeter CLI properties')}</code></td></tr>
        <tr><th>JTL Artifact</th><td><code>${escapeHtml(s.artifacts?.jtl || 'N/A')}</code></td><th>JMeter HTML Dashboard</th><td><code>${escapeHtml(s.artifacts?.htmlReport || 'Not generated')}</code></td></tr>
      </tbody>
    </table>

    <h2>4–9. Executive KPI Summary (Measured Results)</h2>
    <div class="kpi-grid">
      <div class="kpi"><div class="kpi-label">4. Total Requests</div><div class="kpi-val">${k.totalRequests === null ? 'N/A' : Number(k.totalRequests).toLocaleString()}</div></div>
      <div class="kpi"><div class="kpi-label">5. Concurrent Users</div><div class="kpi-val">${escapeHtml(formatMetric(k.concurrentUsers))}</div></div>
      <div class="kpi"><div class="kpi-label">6. Avg Response Time</div><div class="kpi-val">${escapeHtml(formatMetric(k.avgResponseTimeMs, ' ms'))}</div></div>
      <div class="kpi"><div class="kpi-label">7a. P90 Latency</div><div class="kpi-val">${escapeHtml(formatMetric(k.p90ResponseTimeMs, ' ms'))}</div></div>
      <div class="kpi"><div class="kpi-label">7b. P95 Latency</div><div class="kpi-val">${escapeHtml(formatMetric(k.p95ResponseTimeMs, ' ms'))}</div></div>
      <div class="kpi"><div class="kpi-label">7c. P99 Latency</div><div class="kpi-val">${escapeHtml(formatMetric(k.p99ResponseTimeMs, ' ms'))}</div></div>
      <div class="kpi"><div class="kpi-label">8. Throughput</div><div class="kpi-val">${escapeHtml(formatMetric(k.throughputRps, ' req/s'))}</div></div>
      <div class="kpi"><div class="kpi-label">9. Error Rate</div><div class="kpi-val">${k.errorRatePct === null ? 'N/A' : `${escapeHtml(k.errorRatePct)}% (${escapeHtml(k.errorCount ?? 'N/A')})`}</div></div>
    </div>

    <h2>10. API-Wise Performance</h2>
    <table>
      <thead>
        <tr>
          <th>Endpoint</th><th>Requests</th><th>Errors</th><th>Error %</th>
          <th>Avg</th><th>P90</th><th>P95</th><th>P99</th><th>Throughput</th>
        </tr>
      </thead>
      <tbody>${endpointRows}</tbody>
    </table>

    <h2>11. Infrastructure Utilization</h2>
    ${infraHtml}

    <h2>12. Automated Bottleneck Findings</h2>
    <p class="muted">
      Evaluated against configurable thresholds: P95 &lt;= ${s.thresholds.p95ResponseTimeMs} ms,
      P99 &lt;= ${s.thresholds.p99ResponseTimeMs} ms, Error Rate &lt;= ${s.thresholds.errorRatePct}%,
      DB P95 &lt;= ${s.thresholds.dbQueryP95Ms} ms, CPU &lt;= ${s.thresholds.cpuWarningPct}%,
      Memory &lt;= ${s.thresholds.memoryWarningPct}%.
    </p>
    <h3>Requirement compliance</h3>
    ${renderRequirementTable(s.requirementVerdicts)}

    ${findingCards}

    <h2>13. Before-and-After Performance Comparison</h2>
    ${compareHtml}
    ${renderBaselineRegressionHtml(s.baselineRegression)}

    <h2>14. Recommendations</h2>
    <ul>${recsHtml}</ul>
  </div>
</body>
</html>
`;
}

function generateAllReports({
  run,
  infraSnapshot = null,
  thresholds = {},
  comparison = null,
  outputDir = null,
  requirements = [],
  baselineRun = null,
  baselineTolerancePct,
  narrative = null,
}) {
  const analysis = analyzePerformance({
    run,
    infraSnapshot,
    thresholds,
    requirements,
    baselineRun,
    baselineTolerancePct,
  });
  const model = buildReportModel({ run, analysis, comparison, infraSnapshot, narrative });
  const html = renderHtmlReport(model);
  const json = JSON.stringify(model, null, 2);
  const csv = renderCsvReport(model);

  const files = {};
  if (outputDir) {
    try {
      fs.mkdirSync(outputDir, { recursive: true, mode: 0o777 });
      files.html = path.join(outputDir, 'executive-report.html');
      files.json = path.join(outputDir, 'performance-summary.json');
      files.csv = path.join(outputDir, 'endpoint-metrics.csv');
      fs.writeFileSync(files.html, html, { encoding: 'utf8', mode: 0o666 });
      fs.writeFileSync(files.json, json, { encoding: 'utf8', mode: 0o666 });
      fs.writeFileSync(files.csv, csv, { encoding: 'utf8', mode: 0o666 });
      try {
        fs.chmodSync(outputDir, 0o777);
        fs.chmodSync(files.html, 0o666);
        fs.chmodSync(files.json, 0o666);
        fs.chmodSync(files.csv, 0o666);
      } catch (_chmodErr) {
        // Ignore chmod restrictions on platforms/filesystems that do not support POSIX modes
      }
    } catch (writeErr) {
      // If a bind-mounted report directory is read-only or owned by another container UID,
      // still return the freshly generated in-memory report artifacts cleanly.
      files.writeWarning = writeErr.message;
    }
  }

  return { analysis, model, html, json, csv, files };
}

/**
 * Async variant used by the API: generates the narrative (LLM if configured, otherwise rule-based),
 * then renders reports. The verdict is always computed by analyzer.js, never by the LLM.
 */
async function generateReportsWithNarrative({
  run,
  infraSnapshot = null,
  thresholds = {},
  requirements = [],
  baselineRun = null,
  baselineTolerancePct,
  llmConfig,
  fetchImpl,
  ...rest
}) {
  const analysis = analyzePerformance({
    run,
    infraSnapshot,
    thresholds,
    requirements,
    baselineRun,
    baselineTolerancePct,
  });
  const narrative = await generateNarrative({ analysis, run, llmConfig, fetchImpl });
  return generateAllReports({
    run,
    infraSnapshot,
    thresholds,
    requirements,
    baselineRun,
    baselineTolerancePct,
    narrative,
    ...rest,
  });
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) {
      const k = argv[i].slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      args[k] = v;
    }
  }
  return args;
}

if (require.main === module) {
  const args = parseCliArgs(process.argv.slice(2));
  const runDir = args['run-dir'];
  if (!runDir) {
    console.error('Usage: node analysis/reportGenerator.js --run-dir <path> [--out <dir>]');
    process.exit(1);
  }
  const metaPath = path.join(runDir, 'run-metadata.json');
  if (!fs.existsSync(metaPath)) {
    console.error(`[pedp-report] run-metadata.json not found in ${runDir}`);
    process.exit(1);
  }
  const run = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  const jtlPath = path.join(runDir, 'results.jtl');
  if (fs.existsSync(jtlPath)) {
    const parsedJtl = parseJtlFile(jtlPath, { expectedRunId: run.runId || path.basename(runDir) });
    if (parsedJtl.valid) {
      if (!run.summary) run.summary = parsedJtl.summary;
      if (!Array.isArray(run.timeSeries) || run.timeSeries.length === 0) {
        run.timeSeries = parsedJtl.timeSeries;
      }
      if (!run.dataQuality) run.dataQuality = parsedJtl.dataQuality;
    }
  }
  const outDir = args.out || path.resolve(runDir, '..', '..', '..', 'reports', run.runId);
  const result = generateAllReports({
    run,
    infraSnapshot: run.infraSnapshot || null,
    outputDir: outDir,
  });
  console.log(
    `[pedp-report] Generated executive reports for ${run.runId} (verdict=${result.analysis.verdict}) -> ${outDir}`
  );
}

module.exports = {
  buildReportModel,
  renderHtmlReport,
  renderCsvReport,
  generateAllReports,
  generateReportsWithNarrative,
};
