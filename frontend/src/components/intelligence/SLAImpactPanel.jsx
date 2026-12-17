import React from 'react';

export default function SLAImpactPanel({ slaImpact }) {
  if (!slaImpact) {
    return (
      <section className="card">
        <h3>SLA &amp; SLO Compliance Impact</h3>
        <p className="muted">No SLA evaluation available.</p>
      </section>
    );
  }

  const targets = slaImpact.evaluatedTargets || [];

  return (
    <section className="card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '10px' }}>
        <div>
          <h3 style={{ margin: 0 }}>SLA / SLO Compliance Impact</h3>
          {slaImpact.profile && (
            <p className="muted" style={{ margin: '4px 0 0', fontSize: '12px' }}>
              Profile: <strong>{slaImpact.profile.name}</strong> (<code>{slaImpact.profile.profileKey}</code> v{slaImpact.profile.version})
            </p>
          )}
        </div>
        <span
          className={
            slaImpact.status === 'compliant'
              ? 'pill pill-success'
              : slaImpact.status === 'violated'
                ? 'pill pill-danger'
                : 'pill pill-warn'
          }
        >
          SLA: {slaImpact.status}
        </span>
      </div>

      {targets.length === 0 ? (
        <p className="muted">{slaImpact.disclaimer || 'No P3 SLA profile configured for this scope.'}</p>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>Target</th>
                <th>Threshold</th>
                <th>Measured</th>
                <th>Gap %</th>
                <th>Violation Duration</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {targets.map((t) => (
                <tr key={t.metric}>
                  <td><strong>{t.label}</strong></td>
                  <td className="mono">{t.operator} {t.limit} {t.unit}</td>
                  <td className="mono">{t.observed === null ? 'Not measured' : `${t.observed} ${t.unit}`}</td>
                  <td className="mono">{t.breachPct ? `${t.breachPct}%` : '0%'}</td>
                  <td className="mono">{t.violationDurationSeconds ? `~${t.violationDurationSeconds}s` : '—'}</td>
                  <td>
                    <span className={t.status === 'pass' ? 'pill pill-success' : t.status === 'violated' ? 'pill pill-danger' : 'pill'}>
                      {t.status}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {(slaImpact.affectedEndpoints || []).length > 0 && (
        <p style={{ marginTop: '8px', fontSize: '12.5px' }}>
          <strong>Affected Endpoints:</strong> <code>{slaImpact.affectedEndpoints.join(', ')}</code>
        </p>
      )}
      {slaImpact.disclaimer && (
        <p className="muted" style={{ marginTop: '8px', fontSize: '11.5px' }}>
          {slaImpact.disclaimer}
        </p>
      )}
    </section>
  );
}
