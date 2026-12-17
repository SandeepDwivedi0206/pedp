import React from 'react';

export default function AnomalyDetectionPanel({ findings = [], anomalyMetadata = null, onSelectEvidence }) {
  const anomalies = findings.filter((f) => f.findingType === 'anomaly');
  const changePoints = anomalyMetadata?.changePoints || [];
  const algorithms = anomalyMetadata?.algorithmsExecuted || [];

  return (
    <section className="card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
        <h3 style={{ margin: 0 }}>Statistical Anomaly &amp; Change-Point Detection</h3>
        <span className="pill">{anomalies.length} anomaly finding(s)</span>
      </div>

      {changePoints.length > 0 && (
        <div style={{ marginBottom: '12px', padding: '10px 12px', borderRadius: '8px', border: '1px solid var(--border)' }}>
          <strong style={{ fontSize: '12.5px' }}>Detected Regime Change-Points (When Regression Began)</strong>
          <ul style={{ margin: '6px 0 0', paddingLeft: '18px', fontSize: '12.5px' }}>
            {changePoints.map((cp, idx) => (
              <li key={`${cp.metric}-${idx}`} className="mono">
                {cp.metric}: began at <strong>{cp.beganAt || `bucket #${cp.originalIndex}`}</strong> ({cp.beforeMean} -&gt; {cp.afterMean}, {cp.relativeShiftPct > 0 ? '+' : ''}{cp.relativeShiftPct}%, Z={cp.effectZ})
              </li>
            ))}
          </ul>
        </div>
      )}

      {anomalies.length === 0 ? (
        <p className="muted">No statistically significant spikes, error bursts, or throughput instability anomalies were flagged.</p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {anomalies.map((a) => (
            <div key={a.findingUid} style={{ padding: '10px 12px', borderRadius: '8px', border: '1px solid var(--border)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                <strong>[{String(a.severity).toUpperCase()}] {a.title}</strong>
                <span className="muted mono" style={{ fontSize: '11.5px' }}>
                  {a.details?.algorithm || a.algorithmVersion}
                </span>
              </div>
              <p style={{ margin: '6px 0', fontSize: '13px' }}>{a.description}</p>
              {(a.evidenceRefs || []).length > 0 && (
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                  {a.evidenceRefs.map((uid) => (
                    <button
                      key={uid}
                      type="button"
                      className="btn btn-sm"
                      style={{ padding: '2px 8px', fontSize: '11px' }}
                      onClick={() => onSelectEvidence?.(uid)}
                    >
                      Inspect {uid}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {algorithms.length > 0 && (
        <div className="muted mono" style={{ marginTop: '10px', fontSize: '11.5px' }}>
          Algorithms: {algorithms.map((al) => `${al.name} (${al.algorithm})`).join(' · ')}
        </div>
      )}
    </section>
  );
}
