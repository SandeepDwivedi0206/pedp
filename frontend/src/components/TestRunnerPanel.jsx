import React, { useEffect, useState } from 'react';
import { apiClient } from '../api/client';
import WorkloadDesigner from './workload/WorkloadDesigner';

export default function TestRunnerPanel({
  scenarios,
  apps = [],
  selectedAppId = 'sample-billing',
  onSelectAppId,
  activeRun,
  adminToken,
  onRunChanged,
}) {
  const [runnerMode, setRunnerMode] = useState('scenarios');
  const [scenario, setScenario] = useState('smoke');
  const [users, setUsers] = useState(5);
  const [rampUp, setRampUp] = useState(3);
  const [duration, setDuration] = useState(15);
  const [thinkTimeMs, setThinkTimeMs] = useState(300);
  const [weights, setWeights] = useState({
    claimRead: 40,
    claimWrite: 15,
    paymentRead: 20,
    paymentWrite: 10,
    financialReport: 15,
  });
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState(null);

  const selectedScenarioObj = scenarios.find((s) => s.id === scenario);

  useEffect(() => {
    if (!selectedScenarioObj) return;
    setUsers(Math.min(50, selectedScenarioObj.defaults.users));
    setRampUp(Math.min(20, selectedScenarioObj.defaults.rampUp));
    setDuration(Math.min(60, selectedScenarioObj.defaults.duration));
    setThinkTimeMs(selectedScenarioObj.defaults.thinkTimeMs);
    setWeights({ ...selectedScenarioObj.weights });
  }, [scenario, scenarios]);

  async function handleStart(e) {
    e.preventDefault();
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiClient.startRun(
        {
          scenario,
          appId: selectedAppId || 'sample-billing',
          users: Number(users),
          rampUp: Number(rampUp),
          duration: Number(duration),
          thinkTimeMs: Number(thinkTimeMs),
          workload: weights,
        },
        adminToken
      );
      setFeedback({ type: 'ok', text: `Started execution ${res.data.runId}` });
      onRunChanged(res.data.runId);
    } catch (err) {
      setFeedback({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  }

  async function handleStop() {
    if (!activeRun) return;
    setBusy(true);
    setFeedback(null);
    try {
      await apiClient.stopRun(activeRun.runId, adminToken);
      setFeedback({ type: 'ok', text: `Stop requested for ${activeRun.runId}` });
      onRunChanged();
    } catch (err) {
      setFeedback({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  }

  const cliCommand = `.\\jmeter\\scripts\\run-test.ps1 -Scenario ${scenario} -Users ${users} -RampUp ${rampUp} -Duration ${duration} -ThinkTimeMs ${thinkTimeMs}`;

  return (
    <section className="card">
      <div className="card-header">
        <div>
          <h2 className="card-title">Test Execution Manager</h2>
          <p className="card-subtitle">
            {selectedScenarioObj?.description ||
              'Configure scenario parameters, prevent concurrent overload, and monitor live runs.'}
          </p>
        </div>
        {!adminToken && (
          <span className="pill pill-warn">
            Click &ldquo;Unlock Controls&rdquo; in navbar to start/stop runs
          </span>
        )}
      </div>

      <div style={{ display: 'flex', gap: '8px', marginBottom: '14px', borderBottom: '1px solid #e5e7eb', paddingBottom: '10px' }}>
        <button
          type="button"
          className={runnerMode === 'scenarios' ? 'btn btn-primary' : 'btn btn-secondary'}
          onClick={() => setRunnerMode('scenarios')}
        >
          Predefined Scenarios (6)
        </button>
        <button
          type="button"
          className={runnerMode === 'designer' ? 'btn btn-primary' : 'btn btn-secondary'}
          onClick={() => setRunnerMode('designer')}
        >
          Workload &amp; Journey Designer (P4.2)
        </button>
      </div>

      {runnerMode === 'designer' ? (
        <WorkloadDesigner
          apps={apps}
          selectedAppId={selectedAppId}
          onSelectAppId={onSelectAppId}
          adminToken={adminToken}
          activeRun={activeRun}
          onRunChanged={onRunChanged}
        />
      ) : (
        <>
          {feedback && (
            <div
              className={feedback.type === 'error' ? 'banner-error' : 'pill pill-ok'}
              style={{ marginBottom: '12px', display: 'block', padding: '10px 14px', borderRadius: '8px' }}
            >
              {feedback.text}
            </div>
          )}

          <form onSubmit={handleStart}>
        <div className="form-grid">
          <div className="field">
            <label htmlFor="target-app-select">Target Application</label>
            <select
              id="target-app-select"
              value={selectedAppId}
              onChange={(e) => onSelectAppId && onSelectAppId(e.target.value)}
              disabled={Boolean(activeRun)}
            >
              {(apps.length > 0 ? apps : [{ id: 'sample-billing', name: 'Sample Billing API (Built-In)' }]).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </div>

          <div className="field">
            <label htmlFor="scenario-select">Scenario</label>
            <select
              id="scenario-select"
              value={scenario}
              onChange={(e) => setScenario(e.target.value)}
              disabled={Boolean(activeRun)}
            >
              {scenarios.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>

          <div className="field">
            <label htmlFor="users-input">Virtual Users (1–200)</label>
            <input
              id="users-input"
              type="number"
              min={1}
              max={200}
              value={users}
              onChange={(e) => setUsers(e.target.value)}
              disabled={Boolean(activeRun)}
            />
          </div>

          <div className="field">
            <label htmlFor="rampup-input">Ramp-Up (sec)</label>
            <input
              id="rampup-input"
              type="number"
              min={1}
              max={120}
              value={rampUp}
              onChange={(e) => setRampUp(e.target.value)}
              disabled={Boolean(activeRun)}
            />
          </div>

          <div className="field">
            <label htmlFor="duration-input">Duration (sec)</label>
            <input
              id="duration-input"
              type="number"
              min={5}
              max={1800}
              value={duration}
              onChange={(e) => setDuration(e.target.value)}
              disabled={Boolean(activeRun)}
            />
          </div>

          <div className="field">
            <label htmlFor="think-input">Think Time (ms)</label>
            <input
              id="think-input"
              type="number"
              min={0}
              max={5000}
              value={thinkTimeMs}
              onChange={(e) => setThinkTimeMs(e.target.value)}
              disabled={Boolean(activeRun)}
            />
          </div>
        </div>

        <div className="form-grid" style={{ marginTop: '12px' }}>
          {[
            ['claimRead', 'Claim Read %'],
            ['claimWrite', 'Claim Write %'],
            ['paymentRead', 'Payment Read %'],
            ['paymentWrite', 'Payment Write %'],
            ['financialReport', 'Financial Report %'],
          ].map(([key, label]) => (
            <div className="field" key={key}>
              <label htmlFor={`weight-${key}`}>{label}</label>
              <input
                id={`weight-${key}`}
                type="number"
                min={0}
                max={100}
                value={weights[key]}
                onChange={(e) => setWeights((prev) => ({ ...prev, [key]: Number(e.target.value) }))}
                disabled={Boolean(activeRun)}
              />
            </div>
          ))}
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', marginTop: '14px', alignItems: 'center' }}>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || Boolean(activeRun) || !adminToken}
          >
            {activeRun ? `Running (${activeRun.progress?.percentComplete ?? 0}%)` : 'Start JMeter Load Test'}
          </button>

          {activeRun && (
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy || !adminToken}
              onClick={handleStop}
            >
              Stop Active Run
            </button>
          )}
        </div>
      </form>

      <div style={{ marginTop: '14px' }}>
        <div className="kpi-label" style={{ marginBottom: '6px' }}>
          Isolated Apache JMeter Docker Command (Full 200+ VU &amp; HTML Dashboard Report)
        </div>
        <div className="code-box">{cliCommand}</div>
      </div>
        </>
      )}
    </section>
  );
}
