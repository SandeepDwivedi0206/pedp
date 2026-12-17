import React from 'react';

function prioClass(p) {
  if (p === 'critical') return 'pill pill-danger';
  if (p === 'high') return 'pill pill-warn';
  return 'pill pill-info';
}

export default function RecommendationsPanel({ recommendations = [], onSelectEvidence }) {
  return (
    <section className="card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
        <h3 style={{ margin: 0 }}>Evidence-Backed Optimization Recommendations</h3>
        <span className="pill">{recommendations.length} action(s)</span>
      </div>

      {recommendations.length === 0 ? (
        <p className="muted">No recommendations recorded.</p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {recommendations.map((r) => (
            <div key={r.recommendationUid} style={{ padding: '12px', borderRadius: '8px', border: '1px solid var(--border)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <span className={prioClass(r.priority)}>{String(r.priority).toUpperCase()}</span>
                  <strong>{r.title}</strong>
                </div>
                <span className="muted mono" style={{ fontSize: '11.5px' }}>
                  {r.expectedImpactArea} · confidence={r.confidence} · {r.source}
                </span>
              </div>
              <p style={{ margin: '6px 0', fontSize: '13px' }}>{r.description}</p>
              <p className="muted" style={{ margin: '4px 0', fontSize: '12px' }}>
                <strong>Why:</strong> {r.reason}
              </p>
              <p style={{ margin: '4px 0', fontSize: '12px' }}>
                <strong>Suggested Validation Experiment:</strong> {r.validationExperiment}
              </p>
              {(r.supportingEvidence || []).length > 0 && (
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '6px' }}>
                  {r.supportingEvidence.map((uid) => (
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
