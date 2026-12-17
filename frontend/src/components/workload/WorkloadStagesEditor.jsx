import React from 'react';

export default function WorkloadStagesEditor({ loadModel, stages = [], onChange }) {
  const renumber = (list) =>
    list.map((st, idx) => ({
      ...st,
      executionOrder: idx + 1,
    }));

  const addStage = () => {
    const nextIdx = stages.length + 1;
    const newStage = {
      stageId: `stage-${nextIdx}`,
      name: `Stage ${nextIdx}`,
      executionOrder: nextIdx,
      durationSeconds: 30,
      rampUpSeconds: 5,
      targetVus: loadModel === 'vu' ? 10 * nextIdx : null,
      targetRps: loadModel === 'rps' ? 15 * nextIdx : null,
      thinkTimeMs: null,
      pacingMs: null,
    };
    onChange(renumber([...stages, newStage]));
  };

  const updateStage = (idx, patch) => {
    const next = stages.map((s, i) => (i === idx ? { ...s, ...patch } : s));
    onChange(renumber(next));
  };

  const moveStage = (idx, delta) => {
    const target = idx + delta;
    if (target < 0 || target >= stages.length) return;
    const copy = [...stages];
    const [moved] = copy.splice(idx, 1);
    copy.splice(target, 0, moved);
    onChange(renumber(copy));
  };

  const removeStage = (idx) => {
    onChange(renumber(stages.filter((_, i) => i !== idx)));
  };

  return (
    <div style={{ marginBottom: '16px', paddingTop: '12px', borderTop: '1px solid #e5e7eb' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
        <div>
          <h3 style={{ margin: 0, fontSize: '0.98rem' }}>2. Sequential Execution Stages (Optional)</h3>
          <p style={{ margin: '2px 0 0', fontSize: '0.82rem', color: '#6b7280' }}>
            Define ordered ramp, steady, spike, or recovery stages. Leave empty for single-phase execution.
          </p>
        </div>
        <button type="button" className="btn btn-secondary" onClick={addStage}>
          + Add Stage
        </button>
      </div>

      {stages.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          {stages.map((st, idx) => (
            <div
              key={`${st.stageId}-${idx}`}
              style={{
                border: '1px solid #e5e7eb',
                borderRadius: '8px',
                padding: '10px',
                background: '#f9fafb',
              }}
            >
              <div className="form-grid">
                <div className="field">
                  <label>Order</label>
                  <input type="text" value={`#${idx + 1}`} disabled />
                </div>
                <div className="field">
                  <label>Stage ID</label>
                  <input
                    type="text"
                    value={st.stageId}
                    onChange={(e) => updateStage(idx, { stageId: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label>Stage Name</label>
                  <input
                    type="text"
                    value={st.name}
                    onChange={(e) => updateStage(idx, { name: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label>{loadModel === 'rps' ? 'Target RPS' : 'Target VUs'}</label>
                  {loadModel === 'rps' ? (
                    <input
                      type="number"
                      min={0.5}
                      step="0.5"
                      value={st.targetRps ?? ''}
                      onChange={(e) => updateStage(idx, { targetRps: Number(e.target.value), targetVus: null })}
                    />
                  ) : (
                    <input
                      type="number"
                      min={1}
                      value={st.targetVus ?? ''}
                      onChange={(e) => updateStage(idx, { targetVus: Number(e.target.value), targetRps: null })}
                    />
                  )}
                </div>
                <div className="field">
                  <label>Duration (s)</label>
                  <input
                    type="number"
                    min={1}
                    value={st.durationSeconds}
                    onChange={(e) => updateStage(idx, { durationSeconds: Number(e.target.value) })}
                  />
                </div>
                <div className="field">
                  <label>Ramp-up (s)</label>
                  <input
                    type="number"
                    min={0}
                    value={st.rampUpSeconds}
                    onChange={(e) => updateStage(idx, { rampUpSeconds: Number(e.target.value) })}
                  />
                </div>
              </div>
              <div style={{ display: 'flex', gap: '8px', marginTop: '8px' }}>
                <button type="button" className="btn btn-secondary" onClick={() => moveStage(idx, -1)} disabled={idx === 0}>
                  Move Up
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => moveStage(idx, 1)} disabled={idx === stages.length - 1}>
                  Move Down
                </button>
                <button type="button" className="btn btn-danger" onClick={() => removeStage(idx)}>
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
