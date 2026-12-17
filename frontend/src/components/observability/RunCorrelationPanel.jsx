import React, { useState } from 'react';
import { Line } from 'react-chartjs-2';

const METRIC_SERIES_OPTIONS = [
  { key: 'jmeterThroughputRps', label: 'JMeter Throughput (rps)', color: '#22c55e', axis: 'y' },
  { key: 'jmeterP95LatencyMs', label: 'JMeter p95 Latency (ms)', color: '#38bdf8', axis: 'y1' },
  { key: 'appLatencyP95Ms', label: 'App p95 Latency (ms)', color: '#818cf8', axis: 'y1' },
  { key: 'appErrorRatePct', label: 'App Error Rate (%)', color: '#ef4444', axis: 'y' },
  { key: 'cpuUtilizationPct', label: 'CPU Utilization (%)', color: '#f59e0b', axis: 'y' },
  { key: 'memoryUtilizationPct', label: 'Memory Utilization (%)', color: '#ec4899', axis: 'y' },
  { key: 'dbActiveConnections', label: 'DB Active Connections', color: '#14b8a6', axis: 'y' },
];

export default function RunCorrelationPanel({
  timeline = null,
  correlation = null,
  executionWindows = null,
  bottleneckIndicators = [],
  comparison = null,
}) {
  const [selectedKeys, setSelectedKeys] = useState([
    'jmeterThroughputRps',
    'jmeterP95LatencyMs',
    'appLatencyP95Ms',
    'cpuUtilizationPct',
    'dbActiveConnections',
  ]);
  const [phaseFilter, setPhaseFilter] = useState('all');

  const rawBuckets = timeline?.buckets || [];
  const buckets =
    phaseFilter === 'all' ? rawBuckets : rawBuckets.filter((b) => b.phase === phaseFilter);

  function toggleSeries(key) {
    setSelectedKeys((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
    );
  }

  const labels = buckets.map((b) => `${b.timestampUtc.slice(11, 19)}Z (${b.phase})`);
  const datasets = METRIC_SERIES_OPTIONS.filter((opt) => selectedKeys.includes(opt.key)).map((opt) => ({
    label: opt.label,
    data: buckets.map((b) => (b[opt.key] === undefined ? null : b[opt.key])),
    borderColor: opt.color,
    backgroundColor: 'transparent',
    yAxisID: opt.axis,
    spanGaps: false, // Never fabricate lines across missing data
    tension: 0.25,
  }));

  const chartOptions = {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'index', intersect: false },
    plugins: { legend: { position: 'top' } },
    scales: {
      y: { type: 'linear', position: 'left', beginAtZero: true, title: { display: true, text: 'Rate / % / Connections' } },
      y1: { type: 'linear', position: 'right', beginAtZero: true, grid: { drawOnChartArea: false }, title: { display: true, text: 'Latency (ms)' } },
    },
  };

  return (
    <section className="card">
      <div className="card-header">
        <div>
          <h3 className="card-title">Correlated Performance &amp; Telemetry Timeline (UTC)</h3>
          <p className="card-subtitle">
            Shared timeline aligning JMeter load with Application, Infrastructure, and Target Database signals. Gaps denote unavailable data (never rendered as zero).
          </p>
        </div>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
          <span
            className={`pill ${
              correlation?.level === 'exact'
                ? 'pill-ok'
                : correlation?.level === 'strong_mapping'
                  ? 'pill-info'
                  : 'pill-warn'
            }`}
          >
            Correlation: {correlation?.level || 'unavailable'} (
            {Math.round(Number(correlation?.confidence || 0) * 100)}%)
          </span>
          <select
            className="input"
            value={phaseFilter}
            onChange={(e) => setPhaseFilter(e.target.value)}
            style={{ width: 'auto' }}
          >
            <option value="all">Full Window</option>
            <option value="warm_up">Warm-Up</option>
            <option value="steady_state">Steady State</option>
            <option value="cool_down">Cool-Down</option>
          </select>
        </div>
      </div>

      {correlation?.causationDisclaimer && (
        <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginBottom: '10px' }}>
          <strong>Correlation Evidence:</strong> {correlation.causationDisclaimer}
        </div>
      )}

      {executionWindows?.complete && (
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '12px', fontSize: '12px' }}>
          <span className="pill">Warm-Up: {executionWindows.warmUp?.durationSec ?? 0}s</span>
          <span className="pill pill-info">Steady State: {executionWindows.steadyState?.durationSec ?? 0}s</span>
          <span className="pill">Cool-Down: {executionWindows.coolDown?.durationSec ?? 0}s</span>
          {(executionWindows.stages || []).map((st) => (
            <span key={st.stageId} className="pill">
              Stage {st.executionOrder}: {st.name}
            </span>
          ))}
        </div>
      )}

      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '12px' }}>
        {METRIC_SERIES_OPTIONS.map((opt) => (
          <label
            key={opt.key}
            style={{ display: 'flex', alignItems: 'center', gap: '5px', fontSize: '12px', cursor: 'pointer' }}
          >
            <input
              type="checkbox"
              checked={selectedKeys.includes(opt.key)}
              onChange={() => toggleSeries(opt.key)}
            />
            <span style={{ color: opt.color, fontWeight: 600 }}>{opt.label}</span>
          </label>
        ))}
      </div>

      {buckets.length > 0 ? (
        <div style={{ height: '300px', marginBottom: '16px' }}>
          <Line data={{ labels, datasets }} options={chartOptions} />
        </div>
      ) : (
        <div style={{ padding: '24px', textAlign: 'center', color: 'var(--text-secondary)' }}>
          No correlated timeline buckets available yet for this run.
        </div>
      )}

      {/* Deterministic Evidence-Based Bottleneck Indicators */}
      <div style={{ marginTop: '14px' }}>
        <h4 style={{ fontSize: '13.5px', marginBottom: '8px' }}>
          Evidence-Based Bottleneck Indicators ({bottleneckIndicators.length})
        </h4>
        {bottleneckIndicators.length === 0 ? (
          <p style={{ fontSize: '12.5px', color: 'var(--text-secondary)' }}>
            No threshold breaches detected across available telemetry signals for this run.
          </p>
        ) : (
          <div style={{ display: 'grid', gap: '8px' }}>
            {bottleneckIndicators.map((ind) => (
              <div
                key={ind.id}
                className="live-stat"
                style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px' }}
              >
                <div>
                  <div style={{ fontWeight: 700, fontSize: '13px' }}>{ind.title}</div>
                  <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '3px' }}>
                    {ind.explanation}
                  </div>
                  <div className="mono" style={{ fontSize: '11.5px', marginTop: '4px' }}>
                    metric={ind.metric} · observed={ind.observedValue} {ind.unit} · threshold={ind.threshold}
                  </div>
                </div>
                <span
                  className={`pill ${
                    ind.classification === 'confirmed_bottleneck'
                      ? 'pill-danger'
                      : ind.classification === 'possible_bottleneck'
                        ? 'pill-warn'
                        : 'pill-info'
                  }`}
                >
                  {ind.classification}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Baseline vs Current Run Comparison */}
      {comparison && (
        <div style={{ marginTop: '16px' }}>
          <h4 style={{ fontSize: '13.5px', marginBottom: '8px' }}>
            Baseline vs. Current Execution Comparison ({comparison.baselineRunId} → {comparison.currentRunId})
          </h4>
          <table className="data-table">
            <thead>
              <tr>
                <th>Metric</th>
                <th>Baseline</th>
                <th>Current</th>
                <th>Delta</th>
                <th>Delta %</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(comparison.deltas || {}).map(([k, d]) => (
                <tr key={k}>
                  <td className="mono">{k}</td>
                  <td className="mono">{d.baseline ?? 'Unavailable'}</td>
                  <td className="mono">{d.current ?? 'Unavailable'}</td>
                  <td className="mono">{d.delta !== null ? (d.delta > 0 ? `+${d.delta}` : d.delta) : '—'}</td>
                  <td className="mono">{d.deltaPercent !== null ? `${d.deltaPercent > 0 ? '+' : ''}${d.deltaPercent}%` : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
