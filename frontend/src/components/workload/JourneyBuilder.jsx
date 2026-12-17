import React from 'react';
import JourneyStepEditor from './JourneyStepEditor';

export default function JourneyBuilder({ journey, onChange, savedJourneys = [], onSelectSavedJourney }) {
  const steps = journey.steps || [];

  const renumber = (list) =>
    list.map((s, idx) => ({
      ...s,
      executionOrder: idx + 1,
      stepKey: s.stepKey || `step-${idx + 1}`,
    }));

  const addStep = (stepType = 'http_request') => {
    const idx = steps.length + 1;
    const base =
      stepType === 'think_time'
        ? { stepKey: `pause-${idx}`, name: `Think Time ${idx}`, stepType: 'think_time', thinkTimeMs: 500 }
        : {
            stepKey: `req-${idx}`,
            name: `HTTP Step ${idx}`,
            stepType: 'http_request',
            httpMethod: 'GET',
            requestPath: '/health',
            queryParams: {},
            headers: {},
            payloadTemplate: null,
            expectedStatusCodes: [200],
            timeoutMs: 15000,
            assertions: [],
            extractors: [],
          };
    onChange({ ...journey, steps: renumber([...steps, base]) });
  };

  const updateStep = (idx, updated) => {
    onChange({
      ...journey,
      steps: renumber(steps.map((s, i) => (i === idx ? updated : s))),
    });
  };

  const moveStep = (idx, delta) => {
    const target = idx + delta;
    if (target < 0 || target >= steps.length) return;
    const copy = [...steps];
    const [item] = copy.splice(idx, 1);
    copy.splice(target, 0, item);
    onChange({ ...journey, steps: renumber(copy) });
  };

  const removeStep = (idx) => {
    onChange({ ...journey, steps: renumber(steps.filter((_, i) => i !== idx)) });
  };

  return (
    <div style={{ marginBottom: '16px', paddingTop: '12px', borderTop: '1px solid #e5e7eb' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
        <div>
          <h3 style={{ margin: 0, fontSize: '0.98rem' }}>3. User Journey Builder</h3>
          <p style={{ margin: '2px 0 0', fontSize: '0.82rem', color: '#6b7280' }}>
            Relative paths only; credentials are injected securely from encrypted environment settings.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '8px' }}>
          <button type="button" className="btn btn-secondary" onClick={() => addStep('http_request')}>
            + HTTP Step
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => addStep('think_time')}>
            + Think Time
          </button>
        </div>
      </div>

      <div className="form-grid" style={{ marginBottom: '10px' }}>
        <div className="field">
          <label htmlFor="jb-name">Journey Name</label>
          <input
            id="jb-name"
            type="text"
            value={journey.name}
            onChange={(e) => onChange({ ...journey, name: e.target.value })}
            placeholder="e.g., Claims Lookup & Payment Flow"
          />
        </div>
        {savedJourneys.length > 0 && (
          <div className="field">
            <label htmlFor="jb-load">Load Saved Journey</label>
            <select
              id="jb-load"
              defaultValue=""
              onChange={(e) => {
                if (e.target.value) onSelectSavedJourney(e.target.value);
              }}
            >
              <option value="">-- Select saved journey --</option>
              {savedJourneys.map((j) => (
                <option key={j.journeyKey} value={j.journeyKey}>
                  {j.name} (v{j.versionNumber}, {j.steps?.length || 0} steps)
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
        {steps.map((st, idx) => (
          <JourneyStepEditor
            key={`${st.stepKey}-${idx}`}
            step={st}
            index={idx}
            total={steps.length}
            onChange={(updated) => updateStep(idx, updated)}
            onMove={(delta) => moveStep(idx, delta)}
            onRemove={() => removeStep(idx)}
          />
        ))}
      </div>
    </div>
  );
}
