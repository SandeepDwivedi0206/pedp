import React from 'react';

export default function ExecutionPreview({ previewData }) {
  if (!previewData || !previewData.preview) return null;
  const p = previewData.preview;
  const wl = p.workload;

  return (
    <div
      style={{
        marginBottom: '16px',
        padding: '14px',
        borderRadius: '8px',
        border: '1px solid #bfdbfe',
        background: '#eff6ff',
      }}
    >
      <h3 style={{ margin: '0 0 8px 0', fontSize: '0.98rem', color: '#1e3a8a' }}>
        Execution Preview (Configured Workload — Pre-Submission)
      </h3>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
          gap: '8px',
          fontSize: '0.84rem',
          marginBottom: '10px',
        }}
      >
        <div><strong>Application:</strong> {p.application?.name} ({p.application?.id})</div>
        <div><strong>Environment:</strong> {p.environment?.name}</div>
        <div><strong>Target Host:</strong> <code>{p.targetHost}</code></div>
        <div><strong>Execution Engine:</strong> <code>{p.executionEngine}</code></div>
        <div><strong>Pattern / Model:</strong> {wl.pattern} / {wl.loadModel?.toUpperCase()}</div>
        <div>
          <strong>Configured Load:</strong>{' '}
          {wl.loadModel === 'rps'
            ? `${wl.configuredTargetRps ?? 'Staged'} target RPS (max ${wl.concurrencyLimit || p.effectivePolicy?.maxVus} VUs)`
            : `${wl.configuredVirtualUsers ?? 'Staged'} VUs`}
        </div>
        <div><strong>Total Configured Duration:</strong> {wl.totalConfiguredDurationSeconds}s</div>
        <div>
          <strong>Effective Policy Cap:</strong> {p.effectivePolicy?.maxVus} VUs / {p.effectivePolicy?.maxRps} RPS / {p.effectivePolicy?.maxTestDurationSeconds}s
        </div>
      </div>

      {Array.isArray(wl.stages) && wl.stages.length > 0 && (
        <div style={{ marginBottom: '10px' }}>
          <strong style={{ fontSize: '0.84rem' }}>Compiled Stage Timeline ({wl.stages.length} phase(s)):</strong>
          <ul style={{ margin: '4px 0 0 18px', fontSize: '0.82rem' }}>
            {wl.stages.map((st, idx) => (
              <li key={idx}>
                T+{st.delaySeconds}s → T+{st.delaySeconds + st.durationSeconds}s: <strong>{st.name}</strong> —{' '}
                {st.loadModel === 'rps'
                  ? `${st.targetRps} target RPS (up to ${st.numThreads} VUs)`
                  : `${st.numThreads} VUs`}{' '}
                (ramp {st.rampUpSeconds}s)
              </li>
            ))}
          </ul>
        </div>
      )}

      {p.journey && (
        <div style={{ marginBottom: '10px', fontSize: '0.82rem' }}>
          <strong>Journey ({p.journey.name}, {p.journey.stepCount} step(s)):</strong>
          <ol style={{ margin: '4px 0 0 18px' }}>
            {p.journey.steps.map((st) => (
              <li key={st.stepKey}>
                {st.stepType === 'http_request'
                  ? `${st.httpMethod} ${st.requestPath} (expect [${(st.expectedStatusCodes || []).join(',')}], ${st.extractorCount} extractor(s))`
                  : `${st.stepType}: ${st.name}`}
              </li>
            ))}
          </ol>
        </div>
      )}

      {p.dataset && (
        <div style={{ marginBottom: '10px', fontSize: '0.82rem' }}>
          <strong>Dataset:</strong> {p.dataset.name} (v{p.dataset.versionNumber}) — {p.dataset.rowCount} rows, columns:{' '}
          <code>{p.dataset.columns.join(', ')}</code>, allocation: {p.dataset.allocationMode}, exhaustion:{' '}
          {p.dataset.exhaustionPolicy}
        </div>
      )}

      <div
        style={{
          fontSize: '0.78rem',
          color: '#1e40af',
          borderTop: '1px solid #bfdbfe',
          paddingTop: '8px',
        }}
      >
        {p.measurementDisclaimer}
      </div>
    </div>
  );
}
