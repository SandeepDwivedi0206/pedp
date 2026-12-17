import React from 'react';

const PATTERNS = [
  { id: 'smoke', label: 'Smoke' },
  { id: 'load', label: 'Load' },
  { id: 'stress', label: 'Stress' },
  { id: 'spike', label: 'Spike' },
  { id: 'endurance', label: 'Endurance' },
  { id: 'custom', label: 'Custom' },
];

export default function WorkloadBasicSettings({
  apps = [],
  selectedAppId,
  onSelectAppId,
  environments = [],
  selectedEnvironmentId,
  onSelectEnvironmentId,
  workload,
  onChange,
  hasStages,
}) {
  const update = (patch) => onChange({ ...workload, ...patch });

  return (
    <div style={{ marginBottom: '16px' }}>
      <h3 style={{ margin: '0 0 10px 0', fontSize: '0.98rem' }}>1. Target &amp; Workload Settings</h3>
      <div className="form-grid">
        <div className="field">
          <label htmlFor="wd-app">Application</label>
          <select
            id="wd-app"
            value={selectedAppId}
            onChange={(e) => onSelectAppId(e.target.value)}
          >
            {apps.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name} ({a.id})
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <label htmlFor="wd-env">Environment</label>
          <select
            id="wd-env"
            value={selectedEnvironmentId}
            onChange={(e) => onSelectEnvironmentId(e.target.value)}
          >
            {environments.length > 0 ? (
              environments.map((env) => (
                <option key={env.id} value={env.id}>
                  {env.name} — {env.baseUrl}
                </option>
              ))
            ) : (
              <option value={`${selectedAppId}-default`}>default</option>
            )}
          </select>
        </div>

        <div className="field">
          <label htmlFor="wd-name">Workload Name</label>
          <input
            id="wd-name"
            type="text"
            value={workload.name}
            onChange={(e) => update({ name: e.target.value })}
            placeholder="e.g., Billing API Stepped Load"
            required
          />
        </div>

        <div className="field">
          <label htmlFor="wd-pattern">Workload Pattern</label>
          <select
            id="wd-pattern"
            value={workload.pattern}
            onChange={(e) => update({ pattern: e.target.value })}
          >
            {PATTERNS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <label htmlFor="wd-model">Load Model</label>
          <select
            id="wd-model"
            value={workload.loadModel}
            onChange={(e) => {
              const nextModel = e.target.value;
              update({
                loadModel: nextModel,
                virtualUsers: nextModel === 'vu' ? workload.virtualUsers || 10 : null,
                targetRps: nextModel === 'rps' ? workload.targetRps || 20 : null,
                concurrencyLimit: nextModel === 'rps' ? workload.concurrencyLimit || 50 : workload.concurrencyLimit,
              });
            }}
          >
            <option value="vu">VU-Driven (Closed-Loop Concurrency)</option>
            <option value="rps">RPS-Driven (Open-Loop Arrival Rate)</option>
          </select>
        </div>

        {!hasStages && workload.loadModel === 'vu' && (
          <div className="field">
            <label htmlFor="wd-vus">Virtual Users</label>
            <input
              id="wd-vus"
              type="number"
              min={1}
              max={200}
              value={workload.virtualUsers ?? ''}
              onChange={(e) => update({ virtualUsers: Number(e.target.value) })}
            />
          </div>
        )}

        {!hasStages && workload.loadModel === 'rps' && (
          <div className="field">
            <label htmlFor="wd-rps">Target RPS (Configured Ceiling)</label>
            <input
              id="wd-rps"
              type="number"
              min={0.5}
              step="0.5"
              max={500}
              value={workload.targetRps ?? ''}
              onChange={(e) => update({ targetRps: Number(e.target.value) })}
            />
          </div>
        )}

        {workload.loadModel === 'rps' && (
          <div className="field">
            <label htmlFor="wd-conc">Concurrency Limit (Max VUs)</label>
            <input
              id="wd-conc"
              type="number"
              min={1}
              max={200}
              value={workload.concurrencyLimit ?? ''}
              onChange={(e) =>
                update({ concurrencyLimit: e.target.value ? Number(e.target.value) : null })
              }
            />
          </div>
        )}

        {!hasStages && (
          <>
            <div className="field">
              <label htmlFor="wd-dur">Duration (sec)</label>
              <input
                id="wd-dur"
                type="number"
                min={1}
                max={3600}
                value={workload.durationSeconds}
                onChange={(e) => update({ durationSeconds: Number(e.target.value) })}
              />
            </div>
            <div className="field">
              <label htmlFor="wd-ramp">Ramp-up (sec)</label>
              <input
                id="wd-ramp"
                type="number"
                min={0}
                max={3600}
                value={workload.rampUpSeconds}
                onChange={(e) => update({ rampUpSeconds: Number(e.target.value) })}
              />
            </div>
          </>
        )}

        <div className="field">
          <label htmlFor="wd-warmup">Warm-up (sec)</label>
          <input
            id="wd-warmup"
            type="number"
            min={0}
            max={600}
            value={workload.warmUpSeconds}
            onChange={(e) => update({ warmUpSeconds: Number(e.target.value) })}
          />
        </div>

        <div className="field">
          <label htmlFor="wd-cooldown">Cool-down (sec)</label>
          <input
            id="wd-cooldown"
            type="number"
            min={0}
            max={300}
            value={workload.coolDownSeconds}
            onChange={(e) => update({ coolDownSeconds: Number(e.target.value) })}
          />
        </div>

        <div className="field">
          <label htmlFor="wd-think">Default Think Time (ms)</label>
          <input
            id="wd-think"
            type="number"
            min={0}
            max={30000}
            value={workload.thinkTimeMs}
            onChange={(e) => update({ thinkTimeMs: Number(e.target.value) })}
          />
        </div>

        <div className="field">
          <label htmlFor="wd-pacing">Pacing (ms)</label>
          <input
            id="wd-pacing"
            type="number"
            min={0}
            max={60000}
            value={workload.pacingMs}
            onChange={(e) => update({ pacingMs: Number(e.target.value) })}
          />
        </div>
      </div>
    </div>
  );
}
