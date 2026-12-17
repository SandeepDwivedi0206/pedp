import React, { useState } from 'react';

export default function DistributedTracesPanel({ tracesData = null, onFilterChange }) {
  const [errorOnly, setErrorOnly] = useState(false);
  const [serviceFilter, setServiceFilter] = useState('');
  const [operationFilter, setOperationFilter] = useState('');

  const traces = tracesData?.traces || [];
  const availability = tracesData?.availability || 'unavailable';

  function applyFilters(e) {
    e.preventDefault();
    onFilterChange?.({
      errorOnly,
      service: serviceFilter.trim() || undefined,
      operation: operationFilter.trim() || undefined,
    });
  }

  return (
    <section className="card">
      <div className="card-header">
        <div>
          <h3 className="card-title">Distributed Traces</h3>
          <p className="card-subtitle">
            Normalized traces stripped of request payloads, SQL literals, and secrets. Correlation level is stated explicitly per span.
          </p>
        </div>
        <span className={`pill ${availability === 'available' ? 'pill-ok' : 'pill-warn'}`}>
          {traces.length} span(s) · {availability}
        </span>
      </div>

      <form onSubmit={applyFilters} style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '12px', alignItems: 'center' }}>
        <input
          type="text"
          className="input"
          placeholder="Filter by service"
          value={serviceFilter}
          onChange={(e) => setServiceFilter(e.target.value)}
          style={{ maxWidth: '180px' }}
        />
        <input
          type="text"
          className="input"
          placeholder="Filter by operation"
          value={operationFilter}
          onChange={(e) => setOperationFilter(e.target.value)}
          style={{ maxWidth: '180px' }}
        />
        <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12.5px' }}>
          <input
            type="checkbox"
            checked={errorOnly}
            onChange={(e) => setErrorOnly(e.target.checked)}
          />
          Errors only
        </label>
        <button type="submit" className="btn btn-sm">Apply Filters</button>
      </form>

      <div style={{ overflowX: 'auto' }}>
        <table className="data-table">
          <thead>
            <tr>
              <th>Start (UTC)</th>
              <th>Trace / Span ID</th>
              <th>Service</th>
              <th>Operation / Resource</th>
              <th>Duration</th>
              <th>Status</th>
              <th>Correlation</th>
              <th>Provider Link</th>
            </tr>
          </thead>
          <tbody>
            {traces.length === 0 ? (
              <tr>
                <td colSpan={8} style={{ textAlign: 'center', color: 'var(--text-secondary)' }}>
                  No distributed traces available for this run and filter selection.
                </td>
              </tr>
            ) : (
              traces.map((tr) => (
                <tr key={`${tr.traceId}-${tr.spanId}`}>
                  <td className="mono" style={{ fontSize: '11.5px' }}>{tr.startTimestampUtc.slice(11, 19)}Z</td>
                  <td className="mono" style={{ fontSize: '11.5px' }}>
                    {tr.traceId.slice(0, 12)} / {tr.spanId.slice(0, 8)}
                  </td>
                  <td className="mono">{tr.serviceName}</td>
                  <td className="mono" style={{ fontSize: '12px' }}>
                    {tr.operationName}{tr.resourceName ? ` — ${tr.resourceName}` : ''}
                  </td>
                  <td className="mono">{Number(tr.durationMs).toFixed(2)} ms</td>
                  <td>
                    <span className={`pill ${tr.isError ? 'pill-danger' : 'pill-ok'}`}>
                      {tr.isError ? 'ERROR' : 'OK'}
                    </span>
                  </td>
                  <td>
                    <span className={`pill ${tr.correlationLevel === 'exact' ? 'pill-ok' : 'pill-info'}`}>
                      {tr.correlationLevel}
                    </span>
                  </td>
                  <td>
                    {tr.providerUrl ? (
                      <a href={tr.providerUrl} target="_blank" rel="noreferrer" className="btn btn-sm">
                        Open Trace
                      </a>
                    ) : (
                      <span style={{ color: 'var(--text-secondary)', fontSize: '12px' }}>N/A</span>
                    )}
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
