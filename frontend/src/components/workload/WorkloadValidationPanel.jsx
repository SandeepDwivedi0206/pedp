import React from 'react';

export default function WorkloadValidationPanel({ validationResult }) {
  if (!validationResult) return null;
  const { valid, errors = [], warnings = [], effectivePolicy } = validationResult;

  return (
    <div
      style={{
        marginBottom: '14px',
        padding: '12px',
        borderRadius: '8px',
        border: `1px solid ${valid ? '#86efac' : '#fca5a5'}`,
        background: valid ? '#f0fdf4' : '#fef2f2',
      }}
    >
      <div style={{ fontWeight: 700, marginBottom: '6px', color: valid ? '#166534' : '#991b1b' }}>
        {valid ? 'Server Validation Passed' : 'Server Validation Failed'}
      </div>

      {errors.length > 0 && (
        <ul style={{ margin: '4px 0 8px 18px', color: '#991b1b', fontSize: '0.86rem' }}>
          {errors.map((err, idx) => (
            <li key={idx}>{err}</li>
          ))}
        </ul>
      )}

      {warnings.length > 0 && (
        <ul style={{ margin: '4px 0 8px 18px', color: '#92400e', fontSize: '0.84rem' }}>
          {warnings.map((w, idx) => (
            <li key={idx}>Warning: {w}</li>
          ))}
        </ul>
      )}

      {effectivePolicy && (
        <div style={{ fontSize: '0.8rem', color: '#374151', marginTop: '6px' }}>
          <strong>Effective Policy Limits:</strong> maxVus={effectivePolicy.maxVus}, maxRps={effectivePolicy.maxRps},
          maxDuration={effectivePolicy.maxTestDurationSeconds}s, maxStages={effectivePolicy.maxStages}
          {effectivePolicy.allowedPatterns ? `, allowedPatterns=[${effectivePolicy.allowedPatterns.join(', ')}]` : ''}
        </div>
      )}
    </div>
  );
}
