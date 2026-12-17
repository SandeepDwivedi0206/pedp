/**
 * PEDP P6 — 15-Section Executive Performance Intelligence Report Service
 *
 * Generates structured JSON, printable HTML (PDF-export compatible via @media print),
 * and Markdown reports preserving strict separation between measured facts and
 * AI-generated hypotheses.
 */

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmt(val, suffix = '') {
  if (val === null || val === undefined) return 'Unavailable';
  return `${val}${suffix}`;
}

function buildIntelligenceReportModel({ analysis, run = null }) {
  const summary = analysis.summary || {};
  const regressions = (analysis.findings || []).filter((f) => f.findingType === 'regression');
  const anomalies = (analysis.findings || []).filter((f) => f.findingType === 'anomaly');
  const bottlenecks = (analysis.findings || []).filter((f) => f.findingType === 'bottleneck');
  const detHypotheses = (analysis.hypotheses || []).filter((h) => h.source === 'deterministic');
  const aiHypotheses = (analysis.hypotheses || []).filter((h) => h.source === 'ai_assisted');

  return {
    reportType: 'PEDP_P6_PERFORMANCE_INTELLIGENCE_REPORT',
    generatedAt: new Date().toISOString(),
    sections: {
      1: {
        title: 'Executive Summary',
        verdict: analysis.verdict,
        overallScore: analysis.overallScore,
        scoreGrade: analysis.scoreGrade,
        regressionCount: analysis.regressionCount,
        criticalFindingCount: analysis.criticalFindingCount,
        anomalyCount: analysis.anomalyCount,
        slaStatus: analysis.slaStatus,
        deterministicHeadline: summary.headline || '',
        aiAdvisoryInterpretation: summary.aiExecutiveInterpretation || null,
        aiStatus: analysis.aiStatus,
        aiFallbackReason: analysis.aiFallbackReason || null,
      },
      2: {
        title: 'Application and Environment',
        applicationId: analysis.applicationId,
        environmentId: analysis.environmentId,
        applicationName: run?.applicationName || summary.applicationName || analysis.applicationId,
        target: run?.target || summary.target || null,
      },
      3: {
        title: 'Workload Configuration',
        scenario: run?.scenario || summary.scenario || null,
        workloadKey: run?.workloadKey || summary.workloadKey || null,
        workloadVersion: run?.workloadVersion ?? summary.workloadVersion ?? null,
        journeyKey: run?.journeyKey || summary.journeyKey || null,
        journeyVersion: run?.journeyVersion ?? summary.journeyVersion ?? null,
        config: run?.config || summary.workloadConfig || {},
      },
      4: {
        title: 'Execution Summary',
        runId: analysis.runId,
        status: run?.status || summary.runStatus || null,
        startedAt: run?.startedAt || summary.startedAt || null,
        endedAt: run?.endedAt || summary.endedAt || null,
        elapsedSeconds: run?.elapsedSeconds ?? summary.elapsedSeconds ?? null,
        kpis: summary.kpis || run?.summary || {},
      },
      5: {
        title: 'Baseline Comparison',
        comparison: analysis.baselineComparison || null,
      },
      6: {
        title: 'Statistical Analysis',
        statisticalSummary: analysis.baselineComparison?.statisticalSummary || null,
        anomalyAlgorithms: summary.anomalyMetadata?.algorithmsExecuted || [],
        changePoints: summary.anomalyMetadata?.changePoints || [],
        throughputInstability: summary.anomalyMetadata?.throughputInstability || null,
      },
      7: {
        title: 'Regression Findings',
        count: regressions.length,
        items: regressions,
      },
      8: {
        title: 'Anomaly Findings',
        count: anomalies.length,
        items: anomalies,
      },
      9: {
        title: 'Observability Summary',
        dataCoverage: analysis.dataCoverage || {},
        telemetryCorrelationLevel: analysis.dataCoverage?.telemetryCorrelationLevel || 'unavailable',
        telemetrySnapshotUid: analysis.dataCoverage?.telemetrySnapshotUid || null,
      },
      10: {
        title: 'Bottleneck Evidence',
        bottleneckFindings: bottlenecks,
        evidenceCatalog: analysis.evidence || [],
      },
      11: {
        title: 'Root-Cause Hypotheses (Distinct from Measured Facts)',
        deterministicHypotheses: detHypotheses,
        aiAssistedHypotheses: aiHypotheses,
        epistemologicalNotice:
          'Verified measurements are documented in Sections 4–10. Hypotheses in Section 11 require targeted engineering verification and do not constitute proven causation from temporal correlation alone.',
      },
      12: {
        title: 'SLA Impact',
        slaImpact: analysis.slaImpact || { status: analysis.slaStatus },
      },
      13: {
        title: 'Recommendations',
        count: (analysis.recommendations || []).length,
        items: analysis.recommendations || [],
      },
      14: {
        title: 'Data Coverage and Limitations',
        presentDomains: analysis.dataCoverage?.presentDomains || [],
        missingDomains: analysis.dataCoverage?.missingDomains || [],
        baselineLimitations: analysis.baselineComparison?.limitations || [],
        scorecardNote: analysis.scorecard?.note || null,
        unavailableScoreComponents: analysis.scorecard?.unavailableComponents || [],
      },
      15: {
        title: 'Analysis Version and Algorithm Versions',
        analysisUid: analysis.analysisUid,
        analysisVersion: analysis.analysisVersion,
        configVersion: analysis.configVersion,
        algorithmVersion: analysis.algorithmVersion,
        scoringFormulaVersion: analysis.scorecard?.scoringFormulaVersion || 'score-1.0.0',
        aiProvider: analysis.aiProvider,
        aiModel: analysis.aiModel,
        completedAt: analysis.completedAt,
      },
    },
  };
}

function renderIntelligenceReportHtml(reportModel) {
  const s = reportModel.sections;
  const exec = s[1];
  const verdictColor = exec.verdict === 'PASS' ? '#16a34a' : exec.verdict === 'WARN' ? '#d97706' : '#dc2626';
  const k = s[4].kpis || {};

  const findingRows = (items) =>
    items.length === 0
      ? '<p class="muted">None detected.</p>'
      : `<table><thead><tr><th>Severity</th><th>Title</th><th>Metric</th><th>Baseline</th><th>Observed</th><th>Delta</th><th>Evidence</th></tr></thead><tbody>${items
          .map(
            (f) => `<tr>
              <td><strong>${esc(String(f.severity).toUpperCase())}</strong></td>
              <td>${esc(f.title)}<div class="muted">${esc(f.description)}</div></td>
              <td><code>${esc(f.metricName)}</code>${f.endpointName ? `<div class="muted">${esc(f.endpointName)}</div>` : ''}</td>
              <td>${esc(fmt(f.baselineValue, f.unit ? ` ${f.unit}` : ''))}</td>
              <td>${esc(fmt(f.observedValue, f.unit ? ` ${f.unit}` : ''))}</td>
              <td>${f.percentageDelta !== null && f.percentageDelta !== undefined ? `${f.percentageDelta > 0 ? '+' : ''}${esc(f.percentageDelta)}%` : esc(fmt(f.absoluteDelta))}</td>
              <td><code>${esc((f.evidenceRefs || []).join(', ') || '—')}</code></td>
            </tr>`
          )
          .join('')}</tbody></table>`;

  const hypCards = (list, label) =>
    list.length === 0
      ? `<p class="muted">No ${esc(label)} hypotheses.</p>`
      : list
          .map(
            (h) => `<div class="card">
              <div class="row"><strong>[${esc(h.hypothesisUid)}] ${esc(h.title)}</strong>
              <span class="tag">${esc(h.source)} · confidence=${esc(h.confidenceLevel)} (${esc(h.confidenceType)})</span></div>
              <p>${esc(h.description)}</p>
              <p class="muted"><strong>Component:</strong> ${esc(h.suspectedComponent)} · <strong>Supporting Evidence:</strong> <code>${esc((h.supportingEvidence || []).join(', ') || 'none')}</code></p>
              ${(h.recommendedInvestigation || []).length ? `<p><strong>Recommended Investigation:</strong> ${esc(h.recommendedInvestigation.join(' | '))}</p>` : ''}
              ${(h.dataLimitations || []).length ? `<p class="muted"><strong>Limitations:</strong> ${esc(h.dataLimitations.join(' | '))}</p>` : ''}
            </div>`
          )
          .join('');

  const recRows =
    s[13].items.length === 0
      ? '<p class="muted">No recommendations generated.</p>'
      : s[13].items
          .map(
            (r) => `<div class="card">
              <div class="row"><strong>[${esc(r.priority.toUpperCase())}] ${esc(r.title)}</strong>
              <span class="tag">${esc(r.expectedImpactArea)} · ${esc(r.source)}</span></div>
              <p>${esc(r.description)}</p>
              <p class="muted"><strong>Reason:</strong> ${esc(r.reason)} · <strong>Evidence:</strong> <code>${esc((r.supportingEvidence || []).join(', ') || '—')}</code></p>
              <p><strong>Validation Experiment:</strong> ${esc(r.validationExperiment)}</p>
            </div>`
          )
          .join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>PEDP P6 Intelligence Report — ${esc(s[4].runId)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #0f172a; background: #f8fafc; margin: 0; padding: 24px; line-height: 1.5; }
    .container { max-width: 1160px; margin: 0 auto; background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 28px; }
    .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #e2e8f0; padding-bottom: 16px; gap: 16px; flex-wrap: wrap; }
    .verdict { background: ${verdictColor}; color: #fff; padding: 8px 16px; border-radius: 999px; font-weight: 700; font-size: 13px; }
    h1 { margin: 0 0 6px; font-size: 22px; }
    h2 { font-size: 15px; border-bottom: 1px solid #e2e8f0; padding-bottom: 5px; margin-top: 24px; color: #1e293b; }
    .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin: 14px 0; }
    .kpi { background: #f1f5f9; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; }
    .kpi-label { font-size: 11px; text-transform: uppercase; color: #64748b; font-weight: 700; }
    .kpi-val { font-size: 20px; font-weight: 800; margin-top: 4px; }
    table { width: 100%; border-collapse: collapse; font-size: 12.5px; margin-top: 8px; }
    th, td { border: 1px solid #e2e8f0; padding: 7px 9px; text-align: left; vertical-align: top; }
    th { background: #f1f5f9; font-size: 11px; text-transform: uppercase; color: #475569; }
    .card { background: #f8fafc; border: 1px solid #e2e8f0; border-left: 4px solid #3b82f6; border-radius: 8px; padding: 10px 14px; margin-bottom: 10px; font-size: 13px; }
    .row { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
    .tag { font-size: 11px; background: #e2e8f0; color: #334155; padding: 2px 8px; border-radius: 999px; font-weight: 600; }
    .muted { color: #64748b; font-size: 12.5px; }
    .notice { background: #fffbeb; border: 1px solid #fde68a; border-radius: 8px; padding: 10px 12px; font-size: 12.5px; color: #92400e; }
    code { background: #f1f5f9; padding: 1px 5px; border-radius: 4px; font-size: 12px; }
    @media print { body { background: #fff; padding: 0; } .container { border: none; } }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div>
        <h1>PEDP Performance Intelligence Executive Report</h1>
        <div class="muted">Run: <code>${esc(s[4].runId)}</code> · Analysis: <code>${esc(s[15].analysisUid)}</code> (v${esc(s[15].analysisVersion)}) · Generated: ${esc(reportModel.generatedAt)}</div>
      </div>
      <div class="verdict">VERDICT: ${esc(exec.verdict)} · SCORE: ${esc(fmt(exec.overallScore))}/100 (${esc(exec.scoreGrade)})</div>
    </div>

    <h2>1. Executive Summary</h2>
    <p>${esc(exec.deterministicHeadline)}</p>
    ${exec.aiAdvisoryInterpretation ? `<div class="card"><strong>AI-Assisted Advisory Summary (${esc(s[15].aiModel || 'AI')}):</strong><p>${esc(exec.aiAdvisoryInterpretation)}</p></div>` : `<p class="muted">AI advisory status: ${esc(exec.aiStatus)}${exec.aiFallbackReason ? ` — ${esc(exec.aiFallbackReason)}` : ''}.</p>`}

    <h2>2–4. Application, Workload &amp; Measured Execution KPIs</h2>
    <div class="kpi-grid">
      <div class="kpi"><div class="kpi-label">Application / Env</div><div class="kpi-val" style="font-size:14px">${esc(s[2].applicationId)} / ${esc(s[2].environmentId || 'default')}</div></div>
      <div class="kpi"><div class="kpi-label">Scenario</div><div class="kpi-val" style="font-size:15px">${esc(s[3].scenario || 'N/A')}</div></div>
      <div class="kpi"><div class="kpi-label">Total Requests</div><div class="kpi-val">${esc(fmt(k.totalRequests))}</div></div>
      <div class="kpi"><div class="kpi-label">P95 Latency</div><div class="kpi-val">${esc(fmt(k.p95ResponseTimeMs, ' ms'))}</div></div>
      <div class="kpi"><div class="kpi-label">P99 Latency</div><div class="kpi-val">${esc(fmt(k.p99ResponseTimeMs, ' ms'))}</div></div>
      <div class="kpi"><div class="kpi-label">Throughput</div><div class="kpi-val">${esc(fmt(k.throughputRps, ' req/s'))}</div></div>
      <div class="kpi"><div class="kpi-label">Error Rate</div><div class="kpi-val">${esc(fmt(k.errorRatePct, '%'))}</div></div>
      <div class="kpi"><div class="kpi-label">SLA Status</div><div class="kpi-val" style="font-size:15px">${esc(exec.slaStatus)}</div></div>
    </div>

    <h2>5–6. Baseline Comparison &amp; Statistical Analysis</h2>
    ${s[5].comparison?.baselineRunId ? `<p>Baseline Run: <code>${esc(s[5].comparison.baselineRunId)}</code> · Compatibility: <strong>${esc(s[5].comparison.compatibility?.status)}</strong> · Evaluated Metrics: ${esc(s[6].statisticalSummary?.evaluatedMetricsCount ?? 0)} · Statistically Significant: ${esc(s[6].statisticalSummary?.statisticallySignificantCount ?? 0)}</p>` : '<p class="muted">No baseline comparison available.</p>'}

    <h2>7. Regression Findings (${s[7].count})</h2>
    ${findingRows(s[7].items)}

    <h2>8. Anomaly Findings (${s[8].count})</h2>
    ${findingRows(s[8].items)}

    <h2>9–10. Observability Summary &amp; Bottleneck Evidence</h2>
    <p class="muted">Present Domains: ${esc((s[9].dataCoverage.presentDomains || []).join(', ') || 'none')} · Missing Domains: ${esc((s[9].dataCoverage.missingDomains || []).join(', ') || 'none')} · Correlation: <strong>${esc(s[9].telemetryCorrelationLevel)}</strong></p>
    ${findingRows(s[10].bottleneckFindings)}

    <h2>11. Root-Cause Hypotheses</h2>
    <div class="notice">${esc(s[11].epistemologicalNotice)}</div>
    <h3>Deterministic Evidence Hypotheses</h3>
    ${hypCards(s[11].deterministicHypotheses, 'deterministic')}
    <h3>AI-Assisted Advisory Hypotheses</h3>
    ${hypCards(s[11].aiAssistedHypotheses, 'AI-assisted')}

    <h2>12. SLA Impact</h2>
    <p>Status: <strong>${esc(s[12].slaImpact.status || 'not_configured')}</strong> — ${esc(s[12].slaImpact.disclaimer || '')}</p>

    <h2>13. Recommendations (${s[13].count})</h2>
    ${recRows}

    <h2>14–15. Data Limitations &amp; Analysis Provenance</h2>
    <p class="muted">Analysis UID: <code>${esc(s[15].analysisUid)}</code> · Version: v${esc(s[15].analysisVersion)} · Algorithm: <code>${esc(s[15].algorithmVersion)}</code> · Config: <code>${esc(s[15].configVersion)}</code> · Scoring Formula: <code>${esc(s[15].scoringFormulaVersion)}</code></p>
  </div>
</body>
</html>`;
}

function renderIntelligenceReportMarkdown(reportModel) {
  const s = reportModel.sections;
  const exec = s[1];
  const lines = [
    `# PEDP P6 Performance Intelligence Report — \`${s[4].runId}\``,
    '',
    `- **Verdict:** ${exec.verdict} | **Score:** ${fmt(exec.overallScore)}/100 (${exec.scoreGrade}) | **SLA:** ${exec.slaStatus}`,
    `- **Application / Env:** \`${s[2].applicationId}\` / \`${s[2].environmentId || 'default'}\` | **Scenario:** \`${s[3].scenario || 'N/A'}\``,
    `- **Analysis Provenance:** \`${s[15].analysisUid}\` (v${s[15].analysisVersion}, algorithm \`${s[15].algorithmVersion}\`)`,
    '',
    `## 1. Executive Summary`,
    exec.deterministicHeadline,
    '',
    `## 7. Regressions (${s[7].count})`,
    ...(s[7].items.length ? s[7].items.map((f) => `- **[${f.severity.toUpperCase()}]** ${f.title} (Evidence: ${(f.evidenceRefs || []).join(', ') || 'none'})`) : ['- None detected.']),
    '',
    `## 8. Anomalies (${s[8].count})`,
    ...(s[8].items.length ? s[8].items.map((f) => `- **[${f.severity.toUpperCase()}]** ${f.title}`) : ['- None detected.']),
    '',
    `## 11. Root-Cause Hypotheses (Separate from Measured Facts)`,
    ...[...s[11].deterministicHypotheses, ...s[11].aiAssistedHypotheses].map(
      (h) => `- **[${h.source} · ${h.confidenceLevel} (${h.confidenceType})]** ${h.title} — Evidence: ${(h.supportingEvidence || []).join(', ') || 'none'}`
    ),
    '',
    `## 13. Recommendations (${s[13].count})`,
    ...s[13].items.map((r) => `- **[${r.priority.toUpperCase()}]** ${r.title}: ${r.description}`),
  ];
  return `${lines.join('\n')}\n`;
}

module.exports = {
  buildIntelligenceReportModel,
  renderIntelligenceReportHtml,
  renderIntelligenceReportMarkdown,
};
