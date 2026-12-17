import React, { useState } from 'react';
import { Line } from 'react-chartjs-2';

export default function PerformanceTrendsSection({ selectedRunDetail, metrics }) {
  const jtlSeries = selectedRunDetail?.timeSeries || [];
  const liveHistory = metrics?.history || [];
  const [source, setSource] = useState('jtl');

  const effectiveSource = source === 'jtl' && jtlSeries.length > 0 ? 'jtl' : 'live';

  const labels =
    effectiveSource === 'jtl'
      ? jtlSeries.map((pt) =>
          pt.offsetSec !== undefined && pt.offsetSec !== null ? `+${pt.offsetSec}s` : pt.bucket || ''
        )
      : liveHistory.map((pt) => pt.timestamp.slice(11, 19));

  const responseTimeData = {
    labels,
    datasets:
      effectiveSource === 'jtl'
        ? [
            {
              label: 'Avg Response Time (ms)',
              data: jtlSeries.map((pt) => pt.avgResponseTimeMs),
              borderColor: '#38bdf8',
              backgroundColor: 'rgba(56, 189, 248, 0.14)',
              fill: true,
              tension: 0.3,
            },
            {
              label: 'P95 Response Time (ms)',
              data: jtlSeries.map((pt) => pt.p95ResponseTimeMs),
              borderColor: '#818cf8',
              backgroundColor: 'transparent',
              tension: 0.3,
            },
          ]
        : [
            {
              label: 'Live P95 Response Time (ms)',
              data: liveHistory.map((pt) => pt.p95Ms),
              borderColor: '#818cf8',
              backgroundColor: 'rgba(129, 140, 248, 0.16)',
              fill: true,
              tension: 0.3,
            },
          ],
  };

  const throughputData = {
    labels,
    datasets: [
      {
        label: effectiveSource === 'jtl' ? 'Throughput (req/s)' : 'Live Throughput (req/s)',
        data:
          effectiveSource === 'jtl'
            ? jtlSeries.map((pt) => pt.throughputRps)
            : liveHistory.map((pt) => pt.throughputRps ?? 0),
        borderColor: '#22c55e',
        backgroundColor: 'rgba(34, 197, 94, 0.14)',
        fill: true,
        tension: 0.3,
      },
    ],
  };

  const errorRateData = {
    labels,
    datasets: [
      {
        label: effectiveSource === 'jtl' ? 'Error Rate (%)' : 'Live Error Rate (%)',
        data:
          effectiveSource === 'jtl'
            ? jtlSeries.map((pt) => pt.errorRatePct)
            : liveHistory.map((pt) => pt.errorRatePercent ?? 0),
        borderColor: '#ef4444',
        backgroundColor: 'rgba(239, 68, 68, 0.14)',
        fill: true,
        tension: 0.25,
      },
    ],
  };

  const concurrencyData = {
    labels,
    datasets: [
      {
        label: effectiveSource === 'jtl' ? 'Concurrent Virtual Users' : 'Live Active Requests',
        data:
          effectiveSource === 'jtl'
            ? jtlSeries.map((pt) => pt.activeThreads)
            : liveHistory.map((pt) => pt.activeRequests),
        borderColor: '#f59e0b',
        backgroundColor: 'rgba(245, 158, 11, 0.14)',
        fill: true,
        tension: 0.25,
      },
    ],
  };

  const commonOptions = {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'index', intersect: false },
    plugins: { legend: { position: 'top' } },
    scales: { y: { beginAtZero: true } },
  };

  return (
    <section className="card">
      <div className="card-header">
        <div>
          <h2 className="card-title">D. Performance Trends Over Time</h2>
          <p className="card-subtitle">
            {effectiveSource === 'jtl'
              ? `Measured 2-second JTL buckets from run ${selectedRunDetail?.runId}`
              : 'Live backend 5-second rolling telemetry snapshots'}
          </p>
        </div>

        <div style={{ display: 'flex', gap: '8px' }}>
          <button
            type="button"
            className={`btn btn-sm ${effectiveSource === 'jtl' ? 'btn-primary' : ''}`}
            disabled={jtlSeries.length === 0}
            onClick={() => setSource('jtl')}
          >
            Selected Run JTL ({jtlSeries.length} pts)
          </button>
          <button
            type="button"
            className={`btn btn-sm ${effectiveSource === 'live' ? 'btn-primary' : ''}`}
            onClick={() => setSource('live')}
          >
            Live Backend ({liveHistory.length} pts)
          </button>
        </div>
      </div>

      <div className="grid-2">
        <div>
          <h3 className="card-title" style={{ marginBottom: '8px' }}>Response Time Over Time</h3>
          <div className="chart-box-sm">
            <Line data={responseTimeData} options={commonOptions} />
          </div>
        </div>

        <div>
          <h3 className="card-title" style={{ marginBottom: '8px' }}>Throughput Over Time</h3>
          <div className="chart-box-sm">
            <Line data={throughputData} options={commonOptions} />
          </div>
        </div>

        <div>
          <h3 className="card-title" style={{ marginBottom: '8px' }}>Error Rate Over Time</h3>
          <div className="chart-box-sm">
            <Line data={errorRateData} options={commonOptions} />
          </div>
        </div>

        <div>
          <h3 className="card-title" style={{ marginBottom: '8px' }}>Concurrent Users Over Time</h3>
          <div className="chart-box-sm">
            <Line data={concurrencyData} options={commonOptions} />
          </div>
        </div>
      </div>
    </section>
  );
}
