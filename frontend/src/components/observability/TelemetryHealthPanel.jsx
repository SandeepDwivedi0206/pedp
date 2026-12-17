import React from 'react';

export default function TelemetryHealthPanel({ healthData = null, collectionStatus = null }) {
  const providers = healthData?.providers || [];
  const collections = collectionStatus?.collections || [];

  return (
    <section className="card">
      <div className="card-header">
        <div>
          <h3 className="card-title">Telemetry Collection &amp; Provider Operational Health</h3>
          <p className="card-subtitle">
            Observability runs independently of JMeter execution — provider outages or circuit-breaker trips never fail a JMeter run.
          </p>
        </div>
        <span
          className={`pill ${
            healthData?.status === 'healthy'
              ? 'pill-ok'
              : healthData?.status === 'degraded'
                ? 'pill-warn'
                : 'pill-info'
          }`}
        >
          Platform Observability: {healthData?.status || 'unconfigured'}
        </span>
      </div>

      {providers.length > 0 && (
        <div style={{ marginBottom: '14px', overflowX: 'auto' }}>
          <h4 style={{ fontSize: '13px', marginBottom: '6px' }}>Provider Circuit Breakers &amp; Health</h4>
          <table className="data-table">
            <thead>
              <tr>
                <th>Provider</th>
                <th>Health</th>
                <th>Circuit Breaker</th>
                <th>Consecutive Failures</th>
                <th>Last Error</th>
              </tr>
            </thead>
            <tbody>
              {providers.map((p) => (
                <tr key={p.id}>
                  <td className="mono">{p.providerKey} ({p.site})</td>
                  <td><span className={`pill ${p.healthStatus === 'healthy' ? 'pill-ok' : 'pill-warn'}`}>{p.healthStatus}</span></td>
                  <td className="mono">{p.circuitBreaker?.state || 'CLOSED'}</td>
                  <td className="mono">{p.circuitBreaker?.consecutiveFailures ?? 0}</td>
                  <td style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>{p.lastHealthError || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div style={{ overflowX: 'auto' }}>
        <h4 style={{ fontSize: '13px', marginBottom: '6px' }}>Run Collection History</h4>
        <table className="data-table">
          <thead>
            <tr>
              <th>Collection UID</th>
              <th>Trigger</th>
              <th>Status</th>
              <th>Metrics</th>
              <th>Traces</th>
              <th>Correlation</th>
              <th>Partial Errors</th>
            </tr>
          </thead>
          <tbody>
            {collections.length === 0 ? (
              <tr>
                <td colSpan={7} style={{ textAlign: 'center', color: 'var(--text-secondary)' }}>
                  No telemetry collections recorded for this run yet.
                </td>
              </tr>
            ) : (
              collections.map((c) => (
                <tr key={c.id}>
                  <td className="mono" style={{ fontSize: '11.5px' }}>{c.collectionUid}</td>
                  <td><span className="pill">{c.triggerSource}</span></td>
                  <td>
                    <span
                      className={`pill ${
                        c.status === 'COMPLETED'
                          ? 'pill-ok'
                          : c.status === 'PARTIAL'
                            ? 'pill-warn'
                            : c.status === 'FAILED'
                              ? 'pill-danger'
                              : 'pill-info'
                      }`}
                    >
                      {c.status}
                    </span>
                  </td>
                  <td className="mono">{c.metricsCollectedCount}</td>
                  <td className="mono">{c.tracesCollectedCount}</td>
                  <td className="mono">{c.correlationLevel}</td>
                  <td style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                    {(c.partialErrors || []).length > 0
                      ? `${c.partialErrors.length} error(s)`
                      : c.errorMessage || 'None'}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
