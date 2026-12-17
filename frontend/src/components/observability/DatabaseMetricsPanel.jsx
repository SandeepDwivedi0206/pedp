import React from 'react';

function fmt(summary, stat = 'max', suffix = '') {
  if (!summary || summary.availability !== 'available') return 'Unavailable';
  const v = summary[stat] ?? summary.avg ?? summary.max;
  if (v === null || v === undefined) return 'Unavailable';
  return `${Number(v).toFixed(2)}${suffix}`;
}

export default function DatabaseMetricsPanel({ metricSummaries = {}, coverage = {} }) {
  const avail = coverage?.byDomain?.database?.availability || 'unavailable';

  return (
    <section className="card">
      <div className="card-header">
        <div>
          <h3 className="card-title">Target Application Database Monitoring (PostgreSQL)</h3>
          <p className="card-subtitle">
            Strictly scoped to the <strong>Target Application Database</strong> under test — isolated from PEDP&apos;s own platform PostgreSQL database.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '8px' }}>
          <span className="pill pill-info">Target App DB Only</span>
          <span className={`pill ${avail === 'available' ? 'pill-ok' : avail === 'partial' ? 'pill-info' : 'pill-warn'}`}>
            {avail}
          </span>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(165px, 1fr))', gap: '10px' }}>
        <div className="live-stat">
          <div className="live-stat-label">Active Connections</div>
          <div className="live-stat-val">{fmt(metricSummaries['db.connections.active'], 'max')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">Idle Connections</div>
          <div className="live-stat-val">{fmt(metricSummaries['db.connections.idle'], 'avg')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">Pool Saturation</div>
          <div className="live-stat-val">{fmt(metricSummaries['db.pool.utilization'], 'max', '%')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">Pool Wait Time</div>
          <div className="live-stat-val">{fmt(metricSummaries['db.pool.wait_time'], 'max', ' ms')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">Query Latency (Peak)</div>
          <div className="live-stat-val">{fmt(metricSummaries['db.query.latency'], 'max', ' ms')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">Query Throughput</div>
          <div className="live-stat-val">{fmt(metricSummaries['db.query.throughput'], 'avg', ' q/s')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">Slow Query Indicators</div>
          <div className="live-stat-val">{fmt(metricSummaries['db.query.slow_count'], 'sum')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">Lock Waits</div>
          <div className="live-stat-val">{fmt(metricSummaries['db.locks.waiting'], 'max')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">Deadlocks</div>
          <div className="live-stat-val">{fmt(metricSummaries['db.deadlocks.count'], 'sum')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">DB Host CPU / Mem</div>
          <div className="live-stat-val" style={{ fontSize: '14px' }}>
            {fmt(metricSummaries['db.cpu.utilization'], 'max', '%')} / {fmt(metricSummaries['db.memory.utilization'], 'max', '%')}
          </div>
        </div>
      </div>
    </section>
  );
}
