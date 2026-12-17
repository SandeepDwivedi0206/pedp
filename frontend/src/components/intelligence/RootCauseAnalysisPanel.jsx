import React from 'react';

export default function RootCauseAnalysisPanel({
  hypotheses = [],
  evidence = [],
  aiStatus = 'skipped',
  aiModel = null,
  aiFallbackReason = null,
  aiInterpretation = null,
  onSelectEvidence,
}) {
  const verifiedFacts = evidence.filter((e) => e.classification === 'observed_fact').slice(0, 8);
  const detHyps = hypotheses.filter((h) => h.source === 'deterministic');
  const aiHyps = hypotheses.filter((h) => h.source === 'ai_assisted');

  const renderHypCard = (h) => (
    <div
      key={h.hypothesisUid}
      style={{
        padding: '12px',
        borderRadius: '8px',
        border: '1px solid var(--border)',
        marginBottom: '10px',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <strong>[{h.hypothesisUid}] {h.title}</strong>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          <span className={h.source === 'ai_assisted' ? 'pill pill-info' : 'pill'}>
            {h.source === 'ai_assisted' ? 'AI Advisory' : 'Deterministic Evidence'}
          </span>
          <span className="pill">
            confidence: {h.confidenceLevel} ({h.confidenceType})
          </span>
        </div>
      </div>
      <p style={{ margin: '6px 0', fontSize: '13px' }}>{h.description}</p>
      <div className="muted" style={{ fontSize: '12px', marginBottom: '6px' }}>
        <strong>Suspected Component:</strong> <code>{h.suspectedComponent}</code>
      </div>

      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '6px' }}>
        {(h.supportingEvidence || []).map((uid) => (
          <button
            key={uid}
            type="button"
            className="btn btn-sm"
            style={{ padding: '2px 8px', fontSize: '11px' }}
            onClick={() => onSelectEvidence?.(uid)}
          >
            Supporting: {uid}
          </button>
        ))}
        {(h.contradictingEvidence || []).map((uid) => (
          <button
            key={`contra-${uid}`}
            type="button"
            className="btn btn-sm"
            style={{ padding: '2px 8px', fontSize: '11px' }}
            onClick={() => onSelectEvidence?.(uid)}
          >
            Contradicting: {uid}
          </button>
        ))}
      </div>

      {(h.alternativeExplanations || []).length > 0 && (
        <div style={{ fontSize: '12px', marginTop: '4px' }}>
          <strong>Alternative Explanations:</strong> {h.alternativeExplanations.join(' | ')}
        </div>
      )}
      {(h.recommendedInvestigation || []).length > 0 && (
        <div style={{ fontSize: '12px', marginTop: '4px' }}>
          <strong>Recommended Investigation:</strong> {h.recommendedInvestigation.join(' | ')}
        </div>
      )}
      {(h.dataLimitations || []).length > 0 && (
        <div className="muted" style={{ fontSize: '11.5px', marginTop: '4px' }}>
          <strong>Data Limitations:</strong> {h.dataLimitations.join(' | ')}
        </div>
      )}
    </div>
  );

  return (
    <section className="card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '12px' }}>
        <div>
          <h3 style={{ margin: 0 }}>Root Cause Analysis — Verified Facts vs. Hypotheses</h3>
          <p className="muted" style={{ margin: '4px 0 0', fontSize: '12px' }}>
            AI Status: <strong>{aiStatus}</strong>{aiModel ? ` (${aiModel})` : ''}
            {aiFallbackReason ? ` · ${aiFallbackReason}` : ''}
          </p>
        </div>
      </div>

      {aiInterpretation && (
        <div style={{ padding: '10px 12px', borderRadius: '8px', borderLeft: '4px solid var(--accent)', background: 'var(--bg-subtle, rgba(59,130,246,0.08))', marginBottom: '14px' }}>
          <strong style={{ fontSize: '12.5px' }}>AI-Assisted Advisory Interpretation (Non-Authoritative)</strong>
          <p style={{ margin: '4px 0 0', fontSize: '13px' }}>{aiInterpretation}</p>
        </div>
      )}

      <div style={{ marginBottom: '16px' }}>
        <h4 style={{ margin: '0 0 8px', fontSize: '13.5px' }}>1. Verified Measured Facts ({verifiedFacts.length})</h4>
        {verifiedFacts.length === 0 ? (
          <p className="muted">No elevated fact signals recorded.</p>
        ) : (
          <ul style={{ margin: 0, paddingLeft: '18px', fontSize: '12.5px' }}>
            {verifiedFacts.map((e) => (
              <li key={e.evidenceUid} style={{ marginBottom: '4px' }}>
                <code>{e.evidenceUid}</code> [{e.domain}]: {e.summaryText}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div style={{ marginBottom: '14px' }}>
        <h4 style={{ margin: '0 0 8px', fontSize: '13.5px' }}>2. Deterministic Cross-Domain Hypotheses ({detHyps.length})</h4>
        {detHyps.length === 0 ? <p className="muted">No deterministic bottleneck hypotheses raised.</p> : detHyps.map(renderHypCard)}
      </div>

      <div>
        <h4 style={{ margin: '0 0 8px', fontSize: '13.5px' }}>3. AI-Assisted Advisory Hypotheses ({aiHyps.length})</h4>
        {aiHyps.length === 0 ? (
          <p className="muted">
            No AI-assisted hypotheses attached ({aiStatus === 'skipped' ? 'AI not enabled' : aiFallbackReason || 'deterministic fallback active'}).
          </p>
        ) : (
          aiHyps.map(renderHypCard)
        )}
      </div>
    </section>
  );
}
