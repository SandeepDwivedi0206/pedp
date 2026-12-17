import React from 'react';
import { Bar, Doughnut } from 'react-chartjs-2';

function normalizeEndpoints(selectedRun, metrics) {
  const runEndpoints = selectedRun?.summary?.endpoints;
  if (runEndpoints && Object.keys(runEndpoints).length > 0) {
    return Object.entries(runEndpoints)
      .filter(([label]) => !label.startsWith('TX_'))
      .map(([label, ep]) => ({
        endpoint: label,
        samples: ep.samples,
        errors: ep.errors,
        errorPct: ep.errorPct,
        avgMs: ep.avgMs,
        p95Ms: ep.p95Ms,
        p99Ms: ep.p99Ms,
        throughputRps: ep.throughputRps,
      }))
      .sort((a, b) => b.p95Ms - a.p95Ms);
  }

  const liveEndpoints = metrics?.http?.endpoints || {};
  const uptime = Math.max(1, metrics?.uptimeSeconds || 1);
  return Object.entries(liveEndpoints)
    .map(([label, ep]) => ({
      endpoint: label,
      samples: ep.count,
      errors: ep.errorCount,
      errorPct: ep.count > 0 ? Number(((ep.errorCount / ep.count) * 100).toFixed(2)) : 0,
      avgMs: ep.avgMs,
      p95Ms: ep.p95Ms,
      p99Ms: ep.p99Ms,
      throughputRps: Number((ep.count / uptime).toFixed(2)),
    }))
    .sort((a, b) => b.p95Ms - a.p95Ms);
}

export default function ApiPerformanceSection({ selectedRun, metrics }) {
  const endpoints = normalizeEndpoints(selectedRun, metrics);
  const statusCodes = metrics?.http?.statusCodes || {};
  const statusEntries = Object.entries(statusCodes);

  const latencyChartData = {
    labels: endpoints.map((e) => (e.endpoint.length > 32 ? `${e.endpoint.slice(0, 29)}...` : e.endpoint)),
    datasets: [
      {
        label: 'Avg (ms)',
        data: endpoints.map((e) => e.avgMs),
        backgroundColor: 'rgba(56, 189, 248, 0.75)',
        borderRadius: 4,
      },
      {
        label: 'P95 (ms)',
        data: endpoints.map((e) => e.p95Ms),
        backgroundColor: 'rgba(129, 140, 248, 0.85)',
        borderRadius: 4,
      },
      {
        label: 'P99 (ms)',
        data: endpoints.map((e) => e.p99Ms),
        backgroundColor: 'rgba(245, 158, 11, 0.8)',
        borderRadius: 4,
      },
    ],
  };

  const throughputChartData = {
    labels: endpoints.map((e) => (e.endpoint.length > 28 ? `${e.endpoint.slice(0, 25)}...` : e.endpoint)),
    datasets: [
      {
        label: 'Throughput (req/s)',
        data: endpoints.map((e) => e.throughputRps),
        backgroundColor: 'rgba(34, 197, 94, 0.75)',
        borderRadius: 4,
      },
    ],
  };

  const statusChartData = {
    labels: statusEntries.length ? statusEntries.map(([code]) => `HTTP ${code}`) : ['No live responses yet'],
    datasets: [
      {
        data: statusEntries.length ? statusEntries.map(([, count]) => count) : [1],
        backgroundColor: statusEntries.length
          ? statusEntries.map(([code]) => {
              if (code.startsWith('2')) return '#22c55e';
              if (code.startsWith('4')) return '#f59e0b';
              if (code.startsWith('5')) return '#ef4444';
              return '#38bdf8';
            })
          : ['#334155'],
        borderWidth: 0,
      },
    ],
  };

  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
      <div className="grid-2">
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">B. Endpoint Response Times (Avg / P95 / P99)</h2>
              <p className="card-subtitle">
                {selectedRun ? `Measured in run ${selectedRun.runId}` : 'Live backend endpoint latency'}
              </p>
            </div>
          </div>
          <div className="chart-box">
            <Bar
              data={latencyChartData}
              options={{
                indexAxis: 'y',
                responsive: true,
                maintainAspectRatio: false,
                plugins: { legend: { position: 'top' } },
                scales: { x: { beginAtZero: true, title: { display: true, text: 'Milliseconds (ms)' } } },
              }}
            />
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Endpoint Throughput &amp; HTTP Status Distribution</h2>
              <p className="card-subtitle">Measured requests/sec per endpoint and live HTTP status breakdown</p>
            </div>
          </div>
          <div className="grid-2" style={{ gridTemplateColumns: '1.5fr 1fr', gap: '12px' }}>
            <div className="chart-box-sm">
              <Bar
                data={throughputChartData}
                options={{
                  responsive: true,
                  maintainAspectRatio: false,
                  plugins: { legend: { display: false } },
                  scales: { y: { beginAtZero: true } },
                }}
              />
            </div>
            <div className="chart-box-sm">
              <Doughnut
                data={statusChartData}
                options={{
                  responsive: true,
                  maintainAspectRatio: false,
                  plugins: { legend: { position: 'bottom' } },
                }}
              />
            </div>
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Slowest APIs &amp; Endpoint Breakdown</h2>
            <p className="card-subtitle">Sorted by P95 latency (highest first)</p>
          </div>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Endpoint</th>
                <th>Requests</th>
                <th>Errors</th>
                <th>Error %</th>
                <th>Avg (ms)</th>
                <th>P95 (ms)</th>
                <th>P99 (ms)</th>
                <th>Throughput (req/s)</th>
              </tr>
            </thead>
            <tbody>
              {endpoints.length === 0 ? (
                <tr>
                  <td colSpan={8} style={{ color: '#64748b', textAlign: 'center' }}>
                    No measured endpoint samples yet. Run a JMeter test or call the Billing API.
                  </td>
                </tr>
              ) : (
                endpoints.map((ep) => (
                  <tr key={ep.endpoint}>
                    <td style={{ fontWeight: 600 }}>{ep.endpoint}</td>
                    <td>{ep.samples.toLocaleString()}</td>
                    <td>{ep.errors}</td>
                    <td className={ep.errorPct > 1 ? 'delta-bad' : 'delta-good'}>{ep.errorPct}%</td>
                    <td>{ep.avgMs}</td>
                    <td style={{ fontWeight: 700, color: ep.p95Ms > 1000 ? '#f87171' : '#f1f5f9' }}>
                      {ep.p95Ms}
                    </td>
                    <td>{ep.p99Ms}</td>
                    <td>{ep.throughputRps}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
