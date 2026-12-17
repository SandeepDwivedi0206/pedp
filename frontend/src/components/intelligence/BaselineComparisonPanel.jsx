import React from 'react';

export default function BaselineComparisonPanel({ comparison }) {
  if (!comparison) {
    return (
      <section className="card">
        <h3>Historical Baseline Comparison</h3>
        <p className="muted">No baseline comparison recorded for this analysis.</p>
      </section>
    );
  }

  const compat = comparison.compatibility || {};
  const deltas = Object.entries(comparison.metricDeltas || {}).filter(([, d]) => d && d.comparable);

  return (
    <section className="card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '10px' }}>
        <div>
          <h3 style={{ margin: 0 }}>Historical Baseline Comparison &amp; Statistical Significance</h3>
          <p className="muted" style={{ margin: '4px 0 0', fontSize: '12px' }}>
            Baseline Run: <code>{comparison.baselineRunId || 'None'}</code> · Source: <code>{comparison.selectionSource}</code>
          </p>
        </div>
        <span className={compat.status === 'compatible' ? 'pill pill-success' : compat.status === 'incompatible' ? 'pill pill-danger' : 'pill pill-warn'}>
          Compatibility: {compat.status || 'unavailable'}
        </span>
      </div>

      {compat.overrideWarning && (
        <div className="banner-error" style={{ marginBottom: '10px' }}>
          {compat.overrideWarning}
        </div>
      )}

      {deltas.length === 0 ? (
        <p className="muted">No comparable metrics available against a historical baseline.</p>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>Metric</th>
                <th>Baseline</th>
                <th>Current</th>
                <th>Delta</th>
                <th>% Change</th>
                <th>Statistical Significance</th>
                <th>p-value / Samples</th>
              </tr>
            </thead>
            <tbody>
              {deltas.map(([metric, d]) => (
                <tr key={metric}>
                  <td className="mono"><strong>{metric}</strong></td>
                  <td className="mono">{d.baselineValue} {d.unit || ''}</td>
                  <td className="mono">{d.currentValue} {d.unit || ''}</td>
                  <td className="mono">{d.absoluteDelta > 0 ? `+${d.absoluteDelta}` : d.absoluteDelta}</td>
                  <td className="mono">
                    {d.percentageDelta !== null && d.percentageDelta !== undefined
                      ? `${d.percentageDelta > 0 ? '+' : ''}${d.percentageDelta}%`
                      : '—'}
                  </td>
                  <td>
                    <span className="pill">{d.statisticalSignificance}</span>
                  </td>
                  <td className="mono" style={{ fontSize: '11.5px' }}>
                    {d.pValue !== null && d.pValue !== undefined ? `p=${d.pValue}` : 'aggregate'} · n={d.sampleSizeCurrent ?? '?'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {(comparison.limitations || []).length > 0 && (
        <ul className="muted" style={{ marginTop: '10px', paddingLeft: '18px', fontSize: '12px' }}>
          {comparison.limitations.map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ul>
      )}
    </section>
  );
}
