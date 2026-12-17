import React from 'react';
import { Line } from 'react-chartjs-2';
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  Tooltip,
  Legend,
} from 'chart.js';

ChartJS.register(CategoryScale, LinearScale, PointElement, LineElement, Tooltip, Legend);

export default function PerformanceTrendsPanel({ trends }) {
  if (!trends || !Array.isArray(trends.runs) || trends.runs.length === 0) {
    return (
      <section className="card">
        <h3>Historical Performance Intelligence Trends</h3>
        <p className="muted">Complete two or more runs for this application to visualize longitudinal latency, throughput, and score trends.</p>
      </section>
    );
  }

  const runs = trends.runs;
  const labels = runs.map((r) => `${r.runId.slice(-10)} (${r.scenario})`);

  const chartData = {
    labels,
    datasets: [
      {
        label: 'P95 Latency (ms)',
        data: runs.map((r) => r.p95ResponseTimeMs),
        borderColor: '#f59e0b',
        backgroundColor: 'rgba(245,158,11,0.18)',
        yAxisID: 'y',
        tension: 0.25,
      },
      {
        label: 'Intelligence Score (0–100)',
        data: runs.map((r) => r.overallScore),
        borderColor: '#3b82f6',
        backgroundColor: 'rgba(59,130,246,0.18)',
        yAxisID: 'y1',
        tension: 0.25,
      },
    ],
  };

  return (
    <section className="card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '10px' }}>
        <h3 style={{ margin: 0 }}>Historical Performance &amp; Score Trends ({runs.length} runs)</h3>
      </div>

      {trends.mixedWorkloadsWarning && (
        <div className="pill pill-warn" style={{ marginBottom: '10px', display: 'inline-block' }}>
          Warning: {trends.mixedWorkloadsWarning}
        </div>
      )}

      <div style={{ height: '240px', marginBottom: '12px' }}>
        <Line
          data={chartData}
          options={{
            responsive: true,
            maintainAspectRatio: false,
            scales: {
              y: { type: 'linear', position: 'left', title: { display: true, text: 'P95 Latency (ms)' } },
              y1: { type: 'linear', position: 'right', min: 0, max: 100, grid: { drawOnChartArea: false }, title: { display: true, text: 'Score (0–100)' } },
            },
          }}
        />
      </div>

      <div style={{ overflowX: 'auto' }}>
        <table className="data-table">
          <thead>
            <tr>
              <th>Run ID</th>
              <th>Scenario / Workload</th>
              <th>P95 (ms)</th>
              <th>Throughput (rps)</th>
              <th>Error %</th>
              <th>Score / Verdict</th>
              <th>Regressions</th>
            </tr>
          </thead>
          <tbody>
            {runs.slice().reverse().slice(0, 10).map((r) => (
              <tr key={r.runId}>
                <td className="mono">{r.runId}</td>
                <td className="mono">{r.scenario}{r.workloadVersion ? ` @v${r.workloadVersion}` : ''}</td>
                <td className="mono">{r.p95ResponseTimeMs ?? 'N/A'}</td>
                <td className="mono">{r.throughputRps ?? 'N/A'}</td>
                <td className="mono">{r.errorRatePct ?? 'N/A'}%</td>
                <td className="mono">{r.overallScore ?? '—'} ({r.verdict || 'unanalyzed'})</td>
                <td className="mono">{r.regressionCount}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
