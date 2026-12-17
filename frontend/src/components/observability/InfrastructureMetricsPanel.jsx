import React from 'react';

function renderMetricCell(summary, stat = 'max', unit = '') {
  if (!summary || summary.availability !== 'available') {
    return <span style={{ color: 'var(--text-secondary)' }}>Unavailable</span>;
  }
  const val = summary[stat] ?? summary.avg ?? summary.max;
  if (val === null || val === undefined) {
    return <span style={{ color: 'var(--text-secondary)' }}>Unavailable</span>;
  }
  return <span className="mono">{Number(val).toFixed(2)}{unit}</span>;
}

export default function InfrastructureMetricsPanel({ metricSummaries = {}, coverage = {} }) {
  const avail = coverage?.byDomain?.infrastructure?.availability || 'unavailable';

  return (
    <section className="card">
      <div className="card-header">
        <div>
          <h3 className="card-title">Infrastructure Monitoring (Compute, Network, Storage &amp; Containers)</h3>
          <p className="card-subtitle">
            Multi-entity host &amp; container telemetry from historical run snapshots. Missing metrics are explicitly labeled Unavailable (never 0).
          </p>
        </div>
        <span className={`pill ${avail === 'available' ? 'pill-ok' : avail === 'partial' ? 'pill-info' : 'pill-warn'}`}>
          {avail}
        </span>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '12px' }}>
        <div className="live-stat">
          <div className="live-stat-label">Compute</div>
          <div style={{ fontSize: '13px', marginTop: '6px', lineHeight: 1.7 }}>
            <div>CPU Utilization (Peak): {renderMetricCell(metricSummaries['infra.cpu.utilization'], 'max', '%')}</div>
            <div>CPU Saturation (Load): {renderMetricCell(metricSummaries['infra.cpu.saturation'], 'max', '')}</div>
            <div>Memory Utilization (Peak): {renderMetricCell(metricSummaries['infra.memory.utilization'], 'max', '%')}</div>
            <div>Available Memory (Min): {renderMetricCell(metricSummaries['infra.memory.available'], 'min', ' MB')}</div>
            <div>Process CPU / RSS: {renderMetricCell(metricSummaries['infra.process.cpu'], 'max', '%')} / {renderMetricCell(metricSummaries['infra.process.memory'], 'max', ' MB')}</div>
          </div>
        </div>

        <div className="live-stat">
          <div className="live-stat-label">Network</div>
          <div style={{ fontSize: '13px', marginTop: '6px', lineHeight: 1.7 }}>
            <div>Ingress (Peak): {renderMetricCell(metricSummaries['infra.network.ingress'], 'max', ' KB/s')}</div>
            <div>Egress (Peak): {renderMetricCell(metricSummaries['infra.network.egress'], 'max', ' KB/s')}</div>
            <div>Packet Errors: {renderMetricCell(metricSummaries['infra.network.packet_errors'], 'max', ' /s')}</div>
          </div>
        </div>

        <div className="live-stat">
          <div className="live-stat-label">Storage / Disk</div>
          <div style={{ fontSize: '13px', marginTop: '6px', lineHeight: 1.7 }}>
            <div>Disk Utilization: {renderMetricCell(metricSummaries['infra.disk.utilization'], 'max', '%')}</div>
            <div>Disk I/O Rate: {renderMetricCell(metricSummaries['infra.disk.io'], 'max', ' ops/s')}</div>
            <div>Disk Latency: {renderMetricCell(metricSummaries['infra.disk.latency'], 'max', ' ms')}</div>
          </div>
        </div>

        <div className="live-stat">
          <div className="live-stat-label">Containers</div>
          <div style={{ fontSize: '13px', marginTop: '6px', lineHeight: 1.7 }}>
            <div>Container CPU: {renderMetricCell(metricSummaries['infra.container.cpu'], 'max', '%')}</div>
            <div>Container Memory: {renderMetricCell(metricSummaries['infra.container.memory'], 'max', ' MB')}</div>
            <div>Memory Limit: {renderMetricCell(metricSummaries['infra.container.memory_limit'], 'latest', ' MB')}</div>
            <div>Container Restarts: {renderMetricCell(metricSummaries['infra.container.restarts'], 'sum', '')}</div>
          </div>
        </div>
      </div>
    </section>
  );
}
