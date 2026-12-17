import React from 'react';

function fmt(summary, stat = 'max', suffix = '') {
  if (!summary || summary.availability !== 'available') return 'Unavailable';
  const v = summary[stat] ?? summary.avg ?? summary.max;
  if (v === null || v === undefined) return 'Unavailable';
  return `${Number(v).toFixed(2)}${suffix}`;
}

export default function RuntimeMetricsPanel({ metricSummaries = {}, coverage = {} }) {
  const avail = coverage?.byDomain?.runtime?.availability || 'unavailable';

  return (
    <section className="card">
      <div className="card-header">
        <div>
          <h3 className="card-title">Node.js Runtime Monitoring</h3>
          <p className="card-subtitle">
            Event-loop lag, V8 heap/RSS/external memory, garbage collection pause &amp; frequency. Requires opt-in Datadog runtime metrics or PEDP Node Runtime Agent.
          </p>
        </div>
        <span className={`pill ${avail === 'available' ? 'pill-ok' : avail === 'partial' ? 'pill-info' : 'pill-warn'}`}>
          {avail}
        </span>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '10px' }}>
        <div className="live-stat">
          <div className="live-stat-label">Event-Loop Lag (Peak)</div>
          <div className="live-stat-val">{fmt(metricSummaries['runtime.event_loop.lag'], 'max', ' ms')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">Heap Used (Peak)</div>
          <div className="live-stat-val">{fmt(metricSummaries['runtime.memory.heap_used'], 'max', ' MB')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">Heap Total</div>
          <div className="live-stat-val">{fmt(metricSummaries['runtime.memory.heap_total'], 'max', ' MB')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">External Memory</div>
          <div className="live-stat-val">{fmt(metricSummaries['runtime.memory.external'], 'max', ' MB')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">Process RSS</div>
          <div className="live-stat-val">{fmt(metricSummaries['runtime.memory.rss'], 'max', ' MB')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">GC Pause (Peak)</div>
          <div className="live-stat-val">{fmt(metricSummaries['runtime.gc.duration'], 'max', ' ms')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">GC Frequency</div>
          <div className="live-stat-val">{fmt(metricSummaries['runtime.gc.frequency'], 'avg', ' /s')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">Process CPU</div>
          <div className="live-stat-val">{fmt(metricSummaries['runtime.process.cpu'], 'max', '%')}</div>
        </div>
        <div className="live-stat">
          <div className="live-stat-label">Process Uptime</div>
          <div className="live-stat-val">{fmt(metricSummaries['runtime.process.uptime'], 'latest', ' s')}</div>
        </div>
      </div>
    </section>
  );
}
