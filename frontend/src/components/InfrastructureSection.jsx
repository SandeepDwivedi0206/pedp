import React from 'react';
import { Bar } from 'react-chartjs-2';

export default function InfrastructureSection({ health, metrics }) {
  const proc = metrics?.process || {};
  const mem = proc.memory || {};
  const cpu = proc.cpu || {};
  const dbPool = metrics?.database?.pool || {};
  const dbQueries = metrics?.database?.queries || {};
  const dd = metrics?.monitoring?.datadog || {};

  const activeDbConns = Math.max(0, (dbPool.totalCount || 0) - (dbPool.idleCount || 0));

  const poolChartData = {
    labels: ['Active Connections', 'Idle Connections', 'Waiting Requests', 'Max Pool Limit'],
    datasets: [
      {
        label: 'Connections',
        data: [
          activeDbConns,
          dbPool.idleCount || 0,
          dbPool.waitingCount || 0,
          dbPool.maxConnections || 20,
        ],
        backgroundColor: ['#38bdf8', '#22c55e', '#f59e0b', '#475569'],
        borderRadius: 6,
      },
    ],
  };

  const memoryChartData = {
    labels: ['Node RSS (MB)', 'Heap Used (MB)', 'Heap Total (MB)', 'External (MB)'],
    datasets: [
      {
        label: 'Memory (MB)',
        data: [mem.rssMb || 0, mem.heapUsedMb || 0, mem.heapTotalMb || 0, mem.externalMb || 0],
        backgroundColor: ['#818cf8', '#38bdf8', '#6366f1', '#14b8a6'],
        borderRadius: 6,
      },
    ],
  };

  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">C. Infrastructure &amp; Database Monitoring</h2>
            <p className="card-subtitle">
              Real-time container runtime, PostgreSQL connection pool, and Datadog observability state
            </p>
          </div>
          <span className={`pill ${health?.database?.status === 'up' ? 'pill-ok' : 'pill-danger'}`}>
            PostgreSQL: {health?.database?.status === 'up' ? `UP (${health.database.latencyMs} ms)` : 'DOWN'}
          </span>
        </div>

        <div className="kpi-grid">
          <div className="kpi-card">
            <div className="kpi-label">Process CPU Usage</div>
            <div
              className="kpi-value"
              style={{ color: (cpu.percent || 0) > 80 ? '#f87171' : '#4ade80' }}
            >
              {cpu.percent ?? 0}%
            </div>
            <div className="kpi-meta">
              {proc.cpuCores || 1} vCPU cores · User {cpu.userMs || 0} ms
            </div>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">Node.js Memory (RSS)</div>
            <div className="kpi-value">{mem.rssMb ?? 0} MB</div>
            <div className="kpi-meta">
              Heap: {mem.heapUsedMb ?? 0} / {mem.heapTotalMb ?? 0} MB
            </div>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">Host / Container Mem Used</div>
            <div
              className="kpi-value"
              style={{ color: (mem.systemUsedPercent || 0) > 85 ? '#fbbf24' : '#38bdf8' }}
            >
              {mem.systemUsedPercent ?? 0}%
            </div>
            <div className="kpi-meta">
              Free {mem.systemFreeMb ?? 0} / {mem.systemTotalMb ?? 0} MB
            </div>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">DB Query Latency (P95)</div>
            <div className="kpi-value">{dbQueries.p95QueryMs ?? 0} ms</div>
            <div className="kpi-meta">
              Avg {dbQueries.avgQueryMs ?? 0} ms · {dbQueries.totalQueries ?? 0} SQL queries
            </div>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">DB Pool Connections</div>
            <div className="kpi-value">
              {dbPool.totalCount ?? 0} / {dbPool.maxConnections ?? 20}
            </div>
            <div className="kpi-meta">
              Active {activeDbConns} · Idle {dbPool.idleCount ?? 0} · Waiting {dbPool.waitingCount ?? 0}
            </div>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">Observability Mode</div>
            <div className="kpi-value" style={{ fontSize: '18px', color: '#7dd3fc' }}>
              {dd.mode || 'local-fallback'}
            </div>
            <div className="kpi-meta">
              DogStatsD emitted: {dd.dogstatsd?.emittedCount ?? 0} · APM:{' '}
              {dd.apm?.enabled ? 'Active' : 'Fallback'}
            </div>
          </div>
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">PostgreSQL Connection Pool Breakdown</h3>
          </div>
          <div className="chart-box-sm">
            <Bar
              data={poolChartData}
              options={{
                responsive: true,
                maintainAspectRatio: false,
                plugins: { legend: { display: false } },
                scales: { y: { beginAtZero: true } },
              }}
            />
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <h3 className="card-title">Node.js Process Memory Footprint</h3>
          </div>
          <div className="chart-box-sm">
            <Bar
              data={memoryChartData}
              options={{
                responsive: true,
                maintainAspectRatio: false,
                plugins: { legend: { display: false } },
                scales: { y: { beginAtZero: true } },
              }}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
