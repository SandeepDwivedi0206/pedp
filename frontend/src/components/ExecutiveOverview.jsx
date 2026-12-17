import React from 'react';

function statusPillClass(status) {
  const s = String(status || '').toUpperCase();
  if (s === 'RUNNING' || s === 'QUEUED' || s === 'STARTING' || s === 'STOPPING') return 'pill-info';
  if (s === 'COMPLETED') return 'pill-ok';
  if (s === 'CANCELLED') return 'pill-warn';
  if (s === 'FAILED') return 'pill-danger';
  return 'pill';
}

export default function ExecutiveOverview({ activeRun, selectedRun, metrics }) {
  const displayRun = activeRun || selectedRun;
  const summary = displayRun?.summary || null;

  const currentStatus = activeRun
    ? `${activeRun.status.toUpperCase()} (${activeRun.scenario})`
    : selectedRun
      ? `${(selectedRun.status || 'completed').toUpperCase()} (${selectedRun.scenario})`
      : 'IDLE';

  const totalRequests = activeRun
    ? activeRun.progress?.completedRequests ?? 0
    : summary?.totalRequests ?? metrics?.http?.totalRequests ?? 0;

  const virtualUsers = activeRun
    ? `${activeRun.progress?.activeUsers ?? 0} / ${activeRun.config?.users ?? 0}`
    : selectedRun?.config?.users ?? metrics?.http?.activeRequests ?? 0;

  const throughput = summary
    ? `${summary.throughputRps} req/s`
    : metrics?.uptimeSeconds > 0
      ? `${((metrics.http?.totalRequests || 0) / metrics.uptimeSeconds).toFixed(2)} req/s`
      : '0 req/s';

  const avgLatency = summary
    ? `${summary.avgResponseTimeMs} ms`
    : `${metrics?.http?.avgMs ?? 0} ms`;

  const p95Latency = summary
    ? `${summary.p95ResponseTimeMs} ms`
    : `${metrics?.http?.p95Ms ?? 0} ms`;

  const errorRate = summary
    ? `${summary.errorRatePct}%`
    : `${metrics?.http?.errorRatePercent ?? 0}%`;

  const numericErrorRate = summary
    ? summary.errorRatePct
    : metrics?.http?.errorRatePercent ?? 0;

  const numericP95 = summary
    ? summary.p95ResponseTimeMs
    : metrics?.http?.p95Ms ?? 0;

  const sourceLabel = activeRun
    ? `Live Execution: ${activeRun.runId}`
    : selectedRun
      ? `Measured Run: ${selectedRun.runId} (${selectedRun.dataSource || 'measured-jmeter-jtl'})`
      : 'Live Backend Telemetry (/api/metrics)';

  const p95Accent =
    numericP95 > 1000 ? 'kpi-accent-rose' : numericP95 > 500 ? 'kpi-accent-amber' : 'kpi-accent-emerald';
  const errAccent = numericErrorRate > 1 ? 'kpi-accent-rose' : 'kpi-accent-emerald';

  return (
    <section className="card">
      <div className="card-header">
        <div>
          <h2 className="card-title">A. Executive Overview</h2>
          <p className="card-subtitle">Source: {sourceLabel}</p>
        </div>
        <span className={`pill ${statusPillClass(displayRun?.status)}`}>
          <span className={`dot ${activeRun ? 'dot-pulse' : ''}`} />
          Status: {currentStatus}
        </span>
      </div>

      <div className="kpi-grid">
        <div className="kpi-card kpi-accent-cyan">
          <div className="kpi-top">
            <div className="kpi-label">Total Requests</div>
            <div className="kpi-icon" aria-hidden="true">#</div>
          </div>
          <div className="kpi-value">{Number(totalRequests).toLocaleString()}</div>
          <div className="kpi-meta">
            {summary ? `P99: ${summary.p99ResponseTimeMs} ms` : 'Since backend start'}
          </div>
        </div>

        <div className="kpi-card kpi-accent-indigo">
          <div className="kpi-top">
            <div className="kpi-label">{activeRun ? 'Active / Target VUs' : 'Concurrency / Active'}</div>
            <div className="kpi-icon" aria-hidden="true">VU</div>
          </div>
          <div className="kpi-value">{virtualUsers}</div>
          <div className="kpi-meta">
            {activeRun
              ? `Progress: ${activeRun.progress?.percentComplete ?? 0}%`
              : `Live in-flight: ${metrics?.http?.activeRequests ?? 0}`}
          </div>
        </div>

        <div className="kpi-card kpi-accent-cyan">
          <div className="kpi-top">
            <div className="kpi-label">Throughput</div>
            <div className="kpi-icon" aria-hidden="true">⚡</div>
          </div>
          <div className="kpi-value" style={{ color: 'var(--accent)' }}>
            {throughput}
          </div>
          <div className="kpi-meta">
            {summary?.receivedKBPerSec
              ? `${summary.receivedKBPerSec} KB/s received`
              : 'Measured HTTP rate'}
          </div>
        </div>

        <div className="kpi-card kpi-accent-indigo">
          <div className="kpi-top">
            <div className="kpi-label">Avg Response Time</div>
            <div className="kpi-icon" aria-hidden="true">⏱</div>
          </div>
          <div className="kpi-value">{avgLatency}</div>
          <div className="kpi-meta">
            {summary ? `Min ${summary.minResponseTimeMs} ms · Max ${summary.maxResponseTimeMs} ms` : 'Rolling window'}
          </div>
        </div>

        <div className={`kpi-card ${p95Accent}`}>
          <div className="kpi-top">
            <div className="kpi-label">P95 Response Time</div>
            <div className="kpi-icon" aria-hidden="true">P95</div>
          </div>
          <div
            className="kpi-value"
            style={{
              color:
                numericP95 > 1000
                  ? 'var(--danger)'
                  : numericP95 > 500
                    ? 'var(--warning)'
                    : 'var(--success)',
            }}
          >
            {p95Latency}
          </div>
          <div className="kpi-meta">
            {summary ? `P90: ${summary.p90ResponseTimeMs} ms` : `P90: ${metrics?.http?.p90Ms ?? 0} ms`}
          </div>
        </div>

        <div className={`kpi-card ${errAccent}`}>
          <div className="kpi-top">
            <div className="kpi-label">Error Rate</div>
            <div className="kpi-icon" aria-hidden="true">%</div>
          </div>
          <div
            className="kpi-value"
            style={{ color: numericErrorRate > 1 ? 'var(--danger)' : 'var(--success)' }}
          >
            {errorRate}
          </div>
          <div className="kpi-meta">
            {summary
              ? `${summary.errorCount} failed samples`
              : `${metrics?.http?.errorCount ?? 0} HTTP 4xx/5xx`}
          </div>
        </div>
      </div>
    </section>
  );
}
