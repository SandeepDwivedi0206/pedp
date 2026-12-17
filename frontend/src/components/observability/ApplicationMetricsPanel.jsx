import React from 'react';
import { Bar } from 'react-chartjs-2';

function fmtVal(summary, stat = 'avg', suffix = '') {
  if (!summary || summary.availability !== 'available') return 'Unavailable';
  const v = summary.isPercentile ? (summary.peak ?? summary.max) : (summary[stat] ?? summary.avg ?? summary.max);
  if (v === null || v === undefined) return 'Unavailable';
  return `${Number(v).toFixed(2)}${suffix}`;
}

export default function ApplicationMetricsPanel({ metricSummaries = {}, domainSeries = [] }) {
  const apmAvailability =
    metricSummaries['apm.latency.p95']?.availability === 'available' ||
    metricSummaries['apm.request.throughput']?.availability === 'available'
      ? 'available'
      : 'unavailable';

  // Aggregate endpoint p95 latencies & HTTP status counts from normalized dimensions
  const endpointMap = new Map();
  const statusMap = new Map();
  for (const pt of domainSeries || []) {
    if (pt.metricName === 'apm.endpoint.latency.p95' && pt.value !== null) {
      const ep = pt.dimensions?.resource_name || pt.dimensions?.endpoint || 'unknown';
      endpointMap.set(ep, Math.max(endpointMap.get(ep) ?? 0, pt.value));
    }
    if (pt.metricName === 'apm.http.status.count' && pt.value !== null) {
      const code = pt.dimensions?.['http.status_code'] || pt.dimensions?.status_code || 'other';
      statusMap.set(code, (statusMap.get(code) ?? 0) + pt.value);
    }
  }

  const percentiles = [
    { label: 'p50 (Median)', key: 'apm.latency.p50' },
    { label: 'p90', key: 'apm.latency.p90' },
    { label: 'p95', key: 'apm.latency.p95' },
    { label: 'p99', key: 'apm.latency.p99' },
  ];

  const hasPercentiles = percentiles.some((p) => metricSummaries[p.key]?.availability === 'available');

  return (
    <section className="card">
      <div className="card-header">
        <div>
          <h3 className="card-title">Application Performance Monitoring (APM)</h3>
          <p className="card-subtitle">
            Normalized provider latency percentiles (peak across distribution buckets — never averaged), throughput, error rate &amp; status codes.
          </p>
        </div>
        <span className={`pill ${apmAvailability === 'available' ? 'pill-ok' : 'pill-warn'}`}>
          {apmAvailability === 'available' ? 'APM Available' : 'APM Unavailable'}
        </span>
      </div>

      <div className="kpi-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '10px', marginBottom: '16px' }}>
        <div className="live-stat">
          <div className="live-stat-label">App Throughput</div>
          <div className="live-stat-val">{fmtVal(metricSummaries['apm.request.throughput'], 'avg', ' rps')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">Request Count</div>
          <div className="live-stat-val">{fmtVal(metricSummaries['apm.request.count'], 'sum', '')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">App Error Rate</div>
          <div className="live-stat-val">{fmtVal(metricSummaries['apm.error.rate'], 'avg', '%')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">Avg Latency</div>
          <div className="live-stat-val">{fmtVal(metricSummaries['apm.latency.avg'], 'avg', ' ms')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">Peak p95 Latency</div>
          <div className="live-stat-val">{fmtVal(metricSummaries['apm.latency.p95'], 'peak', ' ms')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">Peak p99 Latency</div>
          <div className="live-stat-val">{fmtVal(metricSummaries['apm.latency.p99'], 'peak', ' ms')}</div>
        </div>
      </div>

      {hasPercentiles && (
        <div style={{ height: '210px', marginBottom: '16px' }}>
          <Bar
            data={{
              labels: percentiles.map((p) => p.label),
              datasets: [
                {
                  label: 'Observed Peak Percentile Latency (ms)',
                  data: percentiles.map((p) => metricSummaries[p.key]?.peak ?? null),
                  backgroundColor: ['#38bdf8', '#6366f1', '#f59e0b', '#ef4444'],
                },
              ],
            }}
            options={{
              responsive: true,
              maintainAspectRatio: false,
              scales: { y: { beginAtZero: true } },
            }}
          />
        </div>
      )}

      {endpointMap.size > 0 && (
        <div style={{ marginTop: '10px' }}>
          <h4 style={{ fontSize: '13px', marginBottom: '6px' }}>Endpoint-Level Peak p95 Latency</h4>
          <table className="data-table">
            <thead>
              <tr><th>Endpoint / Resource</th><th>Peak p95 (ms)</th></tr>
            </thead>
            <tbody>
              {Array.from(endpointMap.entries())
                .sort((a, b) => b[1] - a[1])
                .slice(0, 10)
                .map(([ep, ms]) => (
                  <tr key={ep}>
                    <td className="mono">{ep}</td>
                    <td className="mono">{ms.toFixed(2)} ms</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      )}

      {statusMap.size > 0 && (
        <div style={{ marginTop: '12px', display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          {Array.from(statusMap.entries()).map(([code, cnt]) => (
            <span key={code} className={`pill ${String(code).startsWith('5') ? 'pill-danger' : 'pill-info'}`}>
              HTTP {code}: {Math.round(cnt).toLocaleString()}
            </span>
          ))}
        </div>
      )}
    </section>
  );
}
