import React from 'react';

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'];

export default function JourneyStepEditor({ step, index, total, onChange, onMove, onRemove }) {
  const update = (patch) => onChange({ ...step, ...patch });

  const addExtractor = () => {
    const next = [
      ...(step.extractors || []),
      { source: 'json_path', expression: '$.id', variableName: 'extractedId', required: true },
    ];
    update({ extractors: next });
  };

  const updateExtractor = (idx, patch) => {
    const next = (step.extractors || []).map((ex, i) => (i === idx ? { ...ex, ...patch } : ex));
    update({ extractors: next });
  };

  const removeExtractor = (idx) => {
    update({ extractors: (step.extractors || []).filter((_, i) => i !== idx) });
  };

  const addAssertion = () => {
    const next = [
      ...(step.assertions || []),
      { type: 'json_path', path: '$.status', expectedValue: '', existsOnly: true },
    ];
    update({ assertions: next });
  };

  const updateAssertion = (idx, patch) => {
    const next = (step.assertions || []).map((a, i) => (i === idx ? { ...a, ...patch } : a));
    update({ assertions: next });
  };

  const removeAssertion = (idx) => {
    update({ assertions: (step.assertions || []).filter((_, i) => i !== idx) });
  };

  return (
    <div style={{ border: '1px solid #d1d5db', borderRadius: '8px', padding: '12px', background: '#ffffff' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
        <strong>
          Step #{index + 1}: {step.name || step.stepKey}
        </strong>
        <div style={{ display: 'flex', gap: '6px' }}>
          <button type="button" className="btn btn-secondary" onClick={() => onMove(-1)} disabled={index === 0}>
            Up
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => onMove(1)} disabled={index === total - 1}>
            Down
          </button>
          <button type="button" className="btn btn-danger" onClick={onRemove}>
            Remove
          </button>
        </div>
      </div>

      <div className="form-grid">
        <div className="field">
          <label>Step Type</label>
          <select
            value={step.stepType}
            onChange={(e) => update({ stepType: e.target.value })}
          >
            <option value="http_request">HTTP Request</option>
            <option value="think_time">Think Time Pause</option>
            <option value="assertion">Standalone Assertion</option>
          </select>
        </div>

        <div className="field">
          <label>Step Name</label>
          <input
            type="text"
            value={step.name}
            onChange={(e) => update({ name: e.target.value })}
          />
        </div>

        {step.stepType === 'http_request' && (
          <>
            <div className="field">
              <label>Method</label>
              <select
                value={step.httpMethod || 'GET'}
                onChange={(e) => update({ httpMethod: e.target.value })}
              >
                {HTTP_METHODS.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>Relative Path (supports {'{{var}}'})</label>
              <input
                type="text"
                value={step.requestPath || '/'}
                onChange={(e) => update({ requestPath: e.target.value })}
                placeholder="/api/claims/{{claimId}}"
              />
            </div>
            <div className="field">
              <label>Expected Status Codes (comma-sep)</label>
              <input
                type="text"
                value={(step.expectedStatusCodes || [200]).join(',')}
                onChange={(e) => {
                  const parsed = e.target.value
                    .split(',')
                    .map((v) => Number.parseInt(v.trim(), 10))
                    .filter((n) => Number.isInteger(n));
                  update({ expectedStatusCodes: parsed.length > 0 ? parsed : [200] });
                }}
              />
            </div>
            <div className="field">
              <label>Timeout (ms)</label>
              <input
                type="number"
                min={100}
                max={120000}
                value={step.timeoutMs ?? 15000}
                onChange={(e) => update({ timeoutMs: Number(e.target.value) })}
              />
            </div>
          </>
        )}

        {step.stepType === 'think_time' && (
          <div className="field">
            <label>Pause Duration (ms)</label>
            <input
              type="number"
              min={0}
              max={30000}
              value={step.thinkTimeMs ?? 500}
              onChange={(e) => update({ thinkTimeMs: Number(e.target.value) })}
            />
          </div>
        )}
      </div>

      {step.stepType === 'http_request' && ['POST', 'PUT', 'PATCH'].includes(step.httpMethod) && (
        <div className="field" style={{ marginTop: '8px' }}>
          <label>Request Body (JSON / text; supports {'{{param}}'} references)</label>
          <textarea
            rows={3}
            value={
              typeof step.payloadTemplate === 'string'
                ? step.payloadTemplate
                : step.payloadTemplate
                  ? JSON.stringify(step.payloadTemplate, null, 2)
                  : ''
            }
            onChange={(e) => update({ payloadTemplate: e.target.value })}
            placeholder='{"claimId": "{{claimId}}", "amount": "{{paymentAmount}}"}'
            style={{ width: '100%', fontFamily: 'monospace', fontSize: '0.82rem' }}
          />
        </div>
      )}

      {step.stepType === 'http_request' && (
        <div style={{ marginTop: '10px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <div style={{ display: 'flex', gap: '8px' }}>
            <button type="button" className="btn btn-secondary" onClick={addExtractor}>
              + Add Correlation Extractor
            </button>
            <button type="button" className="btn btn-secondary" onClick={addAssertion}>
              + Add JSON Assertion
            </button>
          </div>

          {(step.extractors || []).map((ex, i) => (
            <div key={i} className="form-grid" style={{ background: '#f3f4f6', padding: '8px', borderRadius: '6px' }}>
              <div className="field">
                <label>Extractor Source</label>
                <select value={ex.source} onChange={(e) => updateExtractor(i, { source: e.target.value })}>
                  <option value="json_path">JSONPath</option>
                  <option value="header">Response Header</option>
                </select>
              </div>
              <div className="field">
                <label>{ex.source === 'header' ? 'Header Name' : 'JSONPath'}</label>
                <input
                  type="text"
                  value={ex.expression}
                  onChange={(e) => updateExtractor(i, { expression: e.target.value })}
                  placeholder={ex.source === 'header' ? 'X-Session-Token' : '$.data.token'}
                />
              </div>
              <div className="field">
                <label>Variable Name</label>
                <input
                  type="text"
                  value={ex.variableName}
                  onChange={(e) => updateExtractor(i, { variableName: e.target.value })}
                />
              </div>
              <div className="field">
                <label>Required?</label>
                <select
                  value={ex.required !== false ? 'true' : 'false'}
                  onChange={(e) => updateExtractor(i, { required: e.target.value === 'true' })}
                >
                  <option value="true">Yes (abort iteration on miss)</option>
                  <option value="false">Optional</option>
                </select>
              </div>
              <div style={{ display: 'flex', alignItems: 'flex-end' }}>
                <button type="button" className="btn btn-danger" onClick={() => removeExtractor(i)}>
                  Remove
                </button>
              </div>
            </div>
          ))}

          {(step.assertions || []).map((asrt, i) => (
            <div key={i} className="form-grid" style={{ background: '#eff6ff', padding: '8px', borderRadius: '6px' }}>
              <div className="field">
                <label>JSONPath</label>
                <input
                  type="text"
                  value={asrt.path || ''}
                  onChange={(e) => updateAssertion(i, { path: e.target.value })}
                  placeholder="$.status"
                />
              </div>
              <div className="field">
                <label>Expected Value (blank = exists only)</label>
                <input
                  type="text"
                  value={asrt.expectedValue || ''}
                  onChange={(e) =>
                    updateAssertion(i, {
                      expectedValue: e.target.value,
                      existsOnly: e.target.value.trim() === '',
                    })
                  }
                />
              </div>
              <div style={{ display: 'flex', alignItems: 'flex-end' }}>
                <button type="button" className="btn btn-danger" onClick={() => removeAssertion(i)}>
                  Remove
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
