import React from 'react';

function sevClass(sev) {
  if (sev === 'critical') return 'pill pill-danger';
  if (sev === 'major' || sev === 'warning') return 'pill pill-warn';
  return 'pill pill-info';
}

export default function RegressionFindingsPanel({ findings = [], onSelectEvidence }) {
  const regressions = findings.filter((f) => f.findingType === 'regression' || f.findingType === 'bottleneck');

  return (
    <section className="card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
        <h3 style={{ margin: 0 }}>Automated Regression &amp; Bottleneck Findings</h3>
        <span className="pill">{regressions.length} finding(s)</span>
      </div>

      {regressions.length === 0 ? (
        <p className="muted">No deterministic regressions or cross-domain bottlenecks detected for this run.</p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {regressions.map((f) => (
            <div
              key={f.findingUid}
              style={{
                padding: '12px',
                borderRadius: '8px',
                border: '1px solid var(--border)',
                background: 'var(--bg-subtle, rgba(148,163,184,0.06))',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <span className={sevClass(f.severity)}>{String(f.severity).toUpperCase()}</span>
                  <strong>{f.title}</strong>
                </div>
                <span className="muted mono" style={{ fontSize: '11.5px' }}>
                  {f.detectorName} · confidence={f.confidenceLevel}
                </span>
              </div>
              <p style={{ margin: '6px 0', fontSize: '13px' }}>{f.description}</p>
              <div style={{ display: 'flex', gap: '14px', flexWrap: 'wrap', fontSize: '12px' }} className="muted mono">
                <span>Metric: {f.metricName}</span>
                {f.endpointName && <span>Endpoint: {f.endpointName}</span>}
                <span>Baseline: {f.baselineValue ?? 'N/A'}</span>
                <span>Observed: {f.observedValue ?? 'N/A'} {f.unit || ''}</span>
                {f.percentageDelta !== null && f.percentageDelta !== undefined && (
                  <span>Delta: {f.percentageDelta > 0 ? '+' : ''}{f.percentageDelta}%</span>
                )}
              </div>
              {(f.evidenceRefs || []).length > 0 && (
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px' }}>
                  {f.evidenceRefs.map((uid) => (
                    <button
                      key={uid}
                      type="button"
                      className="btn btn-sm"
                      style={{ padding: '2px 8px', fontSize: '11px' }}
                      onClick={() => onSelectEvidence?.(uid)}
                    >
                      Evidence {uid}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
