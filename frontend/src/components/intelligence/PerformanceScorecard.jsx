import React from 'react';
import { Bar } from 'react-chartjs-2';
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  BarElement,
  Tooltip,
  Legend,
} from 'chart.js';

ChartJS.register(CategoryScale, LinearScale, BarElement, Tooltip, Legend);

const COMPONENT_LABELS = {
  latency: 'Latency',
  errorRate: 'Error Rate',
  throughput: 'Throughput',
  stability: 'Stability',
  slaCompliance: 'SLA Compliance',
  resourceUtilization: 'Compute Resources',
  databaseHealth: 'Database Health',
  runtimeHealth: 'Node.js Runtime',
};

export default function PerformanceScorecard({ scorecard }) {
  if (!scorecard) {
    return (
      <section className="card">
        <h3>Performance Scorecard</h3>
        <p className="muted">Run performance intelligence analysis to compute the deterministic scorecard.</p>
      </section>
    );
  }

  const contributions = scorecard.metricContributions || [];
  const chartData = {
    labels: contributions.map((c) => COMPONENT_LABELS[c.component] || c.component),
    datasets: [
      {
        label: 'Component Score (0–100)',
        data: contributions.map((c) => c.score),
        backgroundColor: contributions.map((c) =>
          c.score >= 85 ? 'rgba(34, 197, 94, 0.75)' : c.score >= 65 ? 'rgba(245, 158, 11, 0.75)' : 'rgba(239, 68, 68, 0.75)'
        ),
        borderRadius: 6,
      },
    ],
  };

  return (
    <section className="card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px', marginBottom: '12px' }}>
        <div>
          <h3 style={{ margin: 0 }}>Deterministic Performance Scorecard</h3>
          <p className="muted" style={{ margin: '4px 0 0', fontSize: '12px' }}>
            Formula <code>{scorecard.scoringFormulaVersion}</code> · Data completeness: <strong>{scorecard.dataCompletenessPct}%</strong>
          </p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <span className="pill pill-info" style={{ fontSize: '14px', fontWeight: 700 }}>
            {scorecard.overallScore !== null && scorecard.overallScore !== undefined ? `${scorecard.overallScore} / 100` : 'N/A'}
          </span>
          <span className="pill" style={{ fontSize: '14px', fontWeight: 700 }}>
            Grade {scorecard.grade || 'N/A'}
          </span>
        </div>
      </div>

      {contributions.length > 0 && (
        <div style={{ height: '220px', marginBottom: '14px' }}>
          <Bar
            data={chartData}
            options={{
              responsive: true,
              maintainAspectRatio: false,
              scales: { y: { min: 0, max: 100 } },
              plugins: { legend: { display: false } },
            }}
          />
        </div>
      )}

      <div style={{ overflowX: 'auto' }}>
        <table className="data-table">
          <thead>
            <tr>
              <th>Component</th>
              <th>Score</th>
              <th>Normalized Weight</th>
              <th>Weighted Contribution</th>
              <th>Measured Inputs</th>
            </tr>
          </thead>
          <tbody>
            {contributions.map((c) => (
              <tr key={c.component}>
                <td><strong>{COMPONENT_LABELS[c.component] || c.component}</strong></td>
                <td className="mono">{c.score}</td>
                <td className="mono">{Math.round((c.normalizedWeight || 0) * 100)}%</td>
                <td className="mono">{c.weightedContribution}</td>
                <td className="mono" style={{ fontSize: '11.5px' }}>
                  {Object.entries(c.inputs || {})
                    .filter(([, v]) => v !== null && v !== undefined)
                    .map(([k, v]) => `${k}=${v}`)
                    .join(', ') || '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {(scorecard.unavailableComponents || []).length > 0 && (
        <p className="muted" style={{ marginTop: '10px', fontSize: '12px' }}>
          Excluded unavailable domains (never assumed healthy):{' '}
          <code>{scorecard.unavailableComponents.join(', ')}</code>
        </p>
      )}
    </section>
  );
}
