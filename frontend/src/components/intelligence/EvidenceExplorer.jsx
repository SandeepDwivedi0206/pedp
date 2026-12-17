import React, { useState } from 'react';

export default function EvidenceExplorer({ evidence = [], highlightedUid = null }) {
  const [domainFilter, setDomainFilter] = useState('all');

  const domains = ['all', ...Array.from(new Set(evidence.map((e) => e.domain)))];
  const visible = domainFilter === 'all' ? evidence : evidence.filter((e) => e.domain === domainFilter);

  return (
    <section className="card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '10px' }}>
        <h3 style={{ margin: 0 }}>Evidence Explorer ({visible.length})</h3>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          {domains.map((d) => (
            <button
              key={d}
              type="button"
              className={`btn btn-sm ${domainFilter === d ? 'btn-primary' : ''}`}
              onClick={() => setDomainFilter(d)}
            >
              {d}
            </button>
          ))}
        </div>
      </div>

      {visible.length === 0 ? (
        <p className="muted">No evidence records available for the selected domain.</p>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>ID</th>
                <th>Domain / Class</th>
                <th>Metric</th>
                <th>Baseline -&gt; Observed</th>
                <th>Provider / Correlation</th>
                <th>Summary &amp; Traces</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((ev) => (
                <tr
                  key={ev.evidenceUid}
                  style={highlightedUid === ev.evidenceUid ? { background: 'rgba(59,130,246,0.14)' } : undefined}
                >
                  <td className="mono"><strong>{ev.evidenceUid}</strong></td>
                  <td>
                    <span className="pill">{ev.domain}</span>
                    <div className="muted" style={{ fontSize: '11px', marginTop: '3px' }}>{ev.classification}</div>
                  </td>
                  <td className="mono">
                    {ev.metricName}
                    {ev.endpointName && <div className="muted">{ev.endpointName}</div>}
                  </td>
                  <td className="mono">
                    {ev.baselineValue ?? 'N/A'} -&gt; <strong>{ev.observedValue ?? 'N/A'}</strong> {ev.unit || ''}
                  </td>
                  <td className="mono" style={{ fontSize: '11.5px' }}>
                    {ev.sourceProvider}
                    <div className="muted">corr={ev.correlationLevel}</div>
                  </td>
                  <td style={{ fontSize: '12.5px' }}>
                    <div>{ev.summaryText}</div>
                    {(ev.traceReferences || []).length > 0 && (
                      <div style={{ marginTop: '4px', display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                        {ev.traceReferences.slice(0, 3).map((tr, i) =>
                          tr.providerUrl ? (
                            <a
                              key={`${ev.evidenceUid}-tr-${i}`}
                              href={tr.providerUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="mono"
                              style={{ fontSize: '11px' }}
                            >
                              Trace {String(tr.traceId).slice(0, 10)} ({tr.durationMs}ms)
                            </a>
                          ) : (
                            <span key={`${ev.evidenceUid}-tr-${i}`} className="mono muted" style={{ fontSize: '11px' }}>
                              Trace {String(tr.traceId).slice(0, 10)} ({tr.durationMs}ms)
                            </span>
                          )
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
