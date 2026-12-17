import React, { useEffect, useState } from 'react';
import { Bar } from 'react-chartjs-2';
import { apiClient, buildExecutiveReportUrl, resolveReportUrl } from '../api/client';

function formatDelta(delta, lowerIsBetter = true) {
  if (!delta) return { text: '—', cls: 'delta-neutral' };
  const sign = delta.diff > 0 ? '+' : '';
  const improved = lowerIsBetter ? delta.diff < 0 : delta.diff > 0;
  const regressed = lowerIsBetter ? delta.diff > 0 : delta.diff < 0;
  const cls = improved ? 'delta-good' : regressed ? 'delta-bad' : 'delta-neutral';
  return {
    text: `${sign}${delta.diff} (${sign}${delta.percentChange}%)`,
    cls,
  };
}

export default function TestHistorySection({ runs, selectedRunId, onSelectRun }) {
  const completedRuns = runs.filter((r) => r.summary);
  const [baselineId, setBaselineId] = useState('');
  const [candidateId, setCandidateId] = useState('');
  const [comparison, setComparison] = useState(null);
  const [cmpError, setCmpError] = useState(null);

  useEffect(() => {
    if (completedRuns.length >= 2 && !baselineId && !candidateId) {
      setBaselineId(completedRuns[1].runId);
      setCandidateId(completedRuns[0].runId);
    }
  }, [completedRuns.length]);

  useEffect(() => {
    if (!baselineId || !candidateId || baselineId === candidateId) {
      setComparison(null);
      return;
    }
    let cancelled = false;
    apiClient
      .compareRuns(baselineId, candidateId)
      .then((res) => {
        if (!cancelled) {
          setComparison(res.data);
          setCmpError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) setCmpError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, [baselineId, candidateId]);

  const compareChartData = comparison
    ? {
        labels: ['Avg Latency (ms)', 'P90 (ms)', 'P95 (ms)', 'P99 (ms)', 'Throughput (req/s)'],
        datasets: [
          {
            label: `Baseline (${comparison.baseline.runId})`,
            data: [
              comparison.baseline.summary.avgResponseTimeMs,
              comparison.baseline.summary.p90ResponseTimeMs,
              comparison.baseline.summary.p95ResponseTimeMs,
              comparison.baseline.summary.p99ResponseTimeMs,
              comparison.baseline.summary.throughputRps,
            ],
            backgroundColor: 'rgba(148, 163, 184, 0.7)',
            borderRadius: 5,
          },
          {
            label: `Candidate (${comparison.candidate.runId})`,
            data: [
              comparison.candidate.summary.avgResponseTimeMs,
              comparison.candidate.summary.p90ResponseTimeMs,
              comparison.candidate.summary.p95ResponseTimeMs,
              comparison.candidate.summary.p99ResponseTimeMs,
              comparison.candidate.summary.throughputRps,
            ],
            backgroundColor: 'rgba(56, 189, 248, 0.85)',
            borderRadius: 5,
          },
        ],
      }
    : null;

  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">F. Test Execution History</h2>
            <p className="card-subtitle">
              Click any execution to inspect its measured endpoints &amp; JTL time-series across the dashboard.
            </p>
          </div>
          <span className="pill pill-info">{runs.length} recorded executions</span>
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Run ID</th>
                <th>Scenario</th>
                <th>Status</th>
                <th>Requests</th>
                <th>Avg (ms)</th>
                <th>P95 (ms)</th>
                <th>P99 (ms)</th>
                <th>Throughput</th>
                <th>Error %</th>
                <th>Source</th>
                <th>Report</th>
              </tr>
            </thead>
            <tbody>
              {runs.length === 0 ? (
                <tr>
                  <td colSpan={11} style={{ textAlign: 'center', color: '#64748b' }}>
                    No recorded executions found in jmeter/results/. Run a scenario to populate history.
                  </td>
                </tr>
              ) : (
                runs.map((run) => {
                  const s = run.summary;
                  const isSelected = run.runId === selectedRunId;
                  return (
                    <tr
                      key={run.runId}
                      className={isSelected ? 'selected-row' : ''}
                      style={{ cursor: 'pointer' }}
                      onClick={() => onSelectRun(run.runId)}
                    >
                      <td style={{ fontWeight: 600, color: isSelected ? '#38bdf8' : '#f1f5f9' }}>
                        {run.runId}
                      </td>
                      <td>{run.scenario}</td>
                      <td>
                        <span
                          className={`pill ${
                            String(run.status || '').toUpperCase() === 'COMPLETED'
                              ? 'pill-ok'
                              : ['RUNNING', 'QUEUED', 'STARTING', 'STOPPING'].includes(
                                    String(run.status || '').toUpperCase()
                                  )
                                ? 'pill-info'
                                : String(run.status || '').toUpperCase() === 'CANCELLED'
                                  ? 'pill-warn'
                                  : 'pill-danger'
                          }`}
                        >
                          {run.status}
                        </span>
                      </td>
                      <td>
                        {s && s.totalRequests !== null && s.totalRequests !== undefined
                          ? s.totalRequests.toLocaleString()
                          : run.progress?.completedRequests ?? '—'}
                      </td>
                      <td>{s && s.avgResponseTimeMs !== null ? s.avgResponseTimeMs : '—'}</td>
                      <td style={{ fontWeight: 700 }}>
                        {s && s.p95ResponseTimeMs !== null ? s.p95ResponseTimeMs : '—'}
                      </td>
                      <td>{s && s.p99ResponseTimeMs !== null ? s.p99ResponseTimeMs : '—'}</td>
                      <td>{s && s.throughputRps !== null ? `${s.throughputRps} req/s` : '—'}</td>
                      <td className={s && s.errorRatePct > 1 ? 'delta-bad' : 'delta-good'}>
                        {s && s.errorRatePct !== null ? `${s.errorRatePct}%` : '—'}
                      </td>
                      <td style={{ color: '#94a3b8', fontSize: '12px' }}>
                        {run.dataSource || 'measured-jmeter-jtl'}
                      </td>
                      <td onClick={(e) => e.stopPropagation()}>
                        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                          {s && (
                            <>
                              <a
                                className="link-btn"
                                href={buildExecutiveReportUrl(run.runId, { format: 'html' })}
                                target="_blank"
                                rel="noreferrer"
                                title="Open Executive HTML Performance Report"
                              >
                                HTML ↗
                              </a>
                              <a
                                className="link-btn"
                                href={buildExecutiveReportUrl(run.runId, { format: 'json', download: true })}
                                title="Download Structured JSON Report"
                              >
                                JSON
                              </a>
                              <a
                                className="link-btn"
                                href={buildExecutiveReportUrl(run.runId, { format: 'csv', download: true })}
                                title="Download CSV Summary Table"
                              >
                                CSV
                              </a>
                            </>
                          )}
                          {run.hasHtmlReport && run.htmlReportUrl && (
                            <a
                              className="link-btn"
                              style={{ color: '#94a3b8' }}
                              href={resolveReportUrl(run.htmlReportUrl)}
                              target="_blank"
                              rel="noreferrer"
                              title="Open Apache JMeter HTML Dashboard"
                            >
                              JMeter ↗
                            </a>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Before-and-After Performance Comparison</h2>
            <p className="card-subtitle">
              Compare any two measured executions to quantify bottleneck impact or optimization gains.
            </p>
          </div>
        </div>

        <div className="form-grid" style={{ marginBottom: '16px' }}>
          <div className="field">
            <label htmlFor="cmp-baseline">Baseline Execution (Before)</label>
            <select
              id="cmp-baseline"
              value={baselineId}
              onChange={(e) => setBaselineId(e.target.value)}
            >
              <option value="">Select baseline run...</option>
              {completedRuns.map((r) => (
                <option key={r.runId} value={r.runId}>
                  {r.runId} ({r.scenario} · P95 {r.summary.p95ResponseTimeMs}ms)
                </option>
              ))}
            </select>
          </div>

          <div className="field">
            <label htmlFor="cmp-candidate">Candidate Execution (After)</label>
            <select
              id="cmp-candidate"
              value={candidateId}
              onChange={(e) => setCandidateId(e.target.value)}
            >
              <option value="">Select candidate run...</option>
              {completedRuns.map((r) => (
                <option key={r.runId} value={r.runId}>
                  {r.runId} ({r.scenario} · P95 {r.summary.p95ResponseTimeMs}ms)
                </option>
              ))}
            </select>
          </div>
        </div>

        {cmpError && <div className="banner-error">{cmpError}</div>}

        {comparison && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '12px', color: '#94a3b8', fontWeight: 600 }}>
                Export Before-vs-After Executive Report:
              </span>
              <a
                className="btn btn-primary"
                style={{ padding: '6px 12px', fontSize: '12px', textDecoration: 'none' }}
                href={buildExecutiveReportUrl(candidateId, { format: 'html', baseline: baselineId })}
                target="_blank"
                rel="noreferrer"
              >
                Open Comparison HTML Report ↗
              </a>
              <a
                className="btn btn-secondary"
                style={{ padding: '6px 12px', fontSize: '12px', textDecoration: 'none' }}
                href={buildExecutiveReportUrl(candidateId, {
                  format: 'json',
                  baseline: baselineId,
                  download: true,
                })}
              >
                Download JSON ↓
              </a>
              <a
                className="btn btn-secondary"
                style={{ padding: '6px 12px', fontSize: '12px', textDecoration: 'none' }}
                href={buildExecutiveReportUrl(candidateId, {
                  format: 'csv',
                  baseline: baselineId,
                  download: true,
                })}
              >
                Download CSV ↓
              </a>
            </div>

            <div className="kpi-grid">
              {[
                ['Avg Latency Delta', comparison.deltas.avgResponseTimeMs, true, 'ms'],
                ['P95 Latency Delta', comparison.deltas.p95ResponseTimeMs, true, 'ms'],
                ['P99 Latency Delta', comparison.deltas.p99ResponseTimeMs, true, 'ms'],
                ['Throughput Delta', comparison.deltas.throughputRps, false, 'req/s'],
                ['Error Rate Delta', comparison.deltas.errorRatePct, true, '%'],
              ].map(([label, delta, lowerIsBetter, unit]) => {
                const fmt = formatDelta(delta, lowerIsBetter);
                return (
                  <div className="kpi-card" key={label}>
                    <div className="kpi-label">{label}</div>
                    <div className={`kpi-value ${fmt.cls}`} style={{ fontSize: '20px' }}>
                      {fmt.text}
                    </div>
                    <div className="kpi-meta">
                      {delta.before} {unit} → {delta.after} {unit}
                    </div>
                  </div>
                );
              })}
            </div>

            {compareChartData && (
              <div className="chart-box-sm">
                <Bar
                  data={compareChartData}
                  options={{
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: { legend: { position: 'top' } },
                    scales: { y: { beginAtZero: true } },
                  }}
                />
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
