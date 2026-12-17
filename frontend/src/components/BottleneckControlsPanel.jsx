import React, { useEffect, useState } from 'react';
import { apiClient } from '../api/client';

const SIM_META = [
  {
    key: 'slowDbQuery',
    title: '1. Slow Database Queries',
    description: 'Executes controlled PostgreSQL pg_sleep() inside db.query() — visible as slow SQL spans in Datadog APM.',
    fields: [{ name: 'delayMs', label: 'DB Delay (ms)', min: 10, max: 3000 }],
  },
  {
    key: 'artificialLatency',
    title: '2. Artificial API Latency',
    description: 'Adds bounded async latency + optional jitter to Billing API handlers without affecting /health or /api/metrics.',
    fields: [
      { name: 'delayMs', label: 'Base Delay (ms)', min: 10, max: 3000 },
      { name: 'jitterMs', label: 'Jitter (ms)', min: 0, max: 1000 },
    ],
  },
  {
    key: 'cpuBurn',
    title: '3. CPU-Intensive Processing',
    description: 'Runs bounded synchronous PBKDF2 hashing work per request to demonstrate event-loop and CPU pressure.',
    fields: [{ name: 'durationMs', label: 'CPU Work (ms)', min: 5, max: 250 }],
  },
  {
    key: 'errorInjection',
    title: '4. Controlled Error Injection',
    description: 'Returns HTTP 500/503 responses at a configured percentage with X-PEDP-Simulated-Error header.',
    fields: [
      { name: 'errorRatePct', label: 'Error Rate (%)', min: 1, max: 100 },
      { name: 'statusCode', label: 'HTTP Code', options: [503, 500, 502, 504] },
    ],
  },
  {
    key: 'dbPoolContention',
    title: '5. DB Connection Pool Contention',
    description: 'Acquires and holds bounded PostgreSQL pool connections to trigger queueing and wait latency.',
    fields: [
      { name: 'heldConnections', label: 'Held Conns', min: 1, max: 18 },
      { name: 'holdMs', label: 'Hold Time (ms)', min: 50, max: 2000 },
    ],
  },
];

export default function BottleneckControlsPanel({ adminToken, onStateChanged }) {
  const [bottlenecks, setBottlenecks] = useState(null);
  const [optimizations, setOptimizations] = useState(null);
  const [draft, setDraft] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);

  async function refreshLab() {
    try {
      const [bRes, oRes] = await Promise.all([
        apiClient.getBottlenecks(),
        apiClient.getOptimizations(),
      ]);
      setBottlenecks(bRes.data);
      setDraft(bRes.data.simulations);
      setOptimizations(oRes.data);
    } catch (err) {
      setMessage({ type: 'error', text: err.message });
    }
  }

  useEffect(() => {
    refreshLab();
  }, []);

  async function applySimulation(key, nextCfg) {
    setBusy(true);
    setMessage(null);
    try {
      const res = await apiClient.updateBottlenecks({ [key]: nextCfg }, adminToken);
      setBottlenecks(res.data);
      setDraft(res.data.simulations);
      setMessage({
        type: 'ok',
        text: `${key} ${nextCfg.enabled ? 'ENABLED' : 'DISABLED'} (Active simulations: ${res.data.activeCount})`,
      });
      onStateChanged?.();
    } catch (err) {
      setMessage({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  }

  async function handleResetAll() {
    setBusy(true);
    setMessage(null);
    try {
      const res = await apiClient.resetBottlenecks(adminToken);
      setBottlenecks(res.data);
      setDraft(res.data.simulations);
      setMessage({ type: 'ok', text: 'All bottleneck simulations disabled and reset to safe defaults.' });
      onStateChanged?.();
    } catch (err) {
      setMessage({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleIndexes(enabled) {
    setBusy(true);
    setMessage(null);
    try {
      const res = await apiClient.toggleIndexes(enabled, adminToken);
      setOptimizations((prev) => ({ ...prev, indexes: res.data }));
      setMessage({
        type: 'ok',
        text: enabled
          ? `Restored all ${res.data.presentCount}/${res.data.totalCount} PostgreSQL performance indexes (+ ANALYZE).`
          : `Dropped secondary PostgreSQL indexes (${res.data.presentCount}/${res.data.totalCount} remaining) to simulate unindexed queries.`,
      });
      onStateChanged?.();
    } catch (err) {
      setMessage({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleCache(enabled) {
    setBusy(true);
    setMessage(null);
    try {
      const ttl = optimizations?.cache?.ttlSeconds || 30;
      const res = await apiClient.toggleCache(enabled, ttl, adminToken);
      setOptimizations((prev) => ({ ...prev, cache: res.data }));
      setMessage({
        type: 'ok',
        text: `Financial Report Cache ${enabled ? 'ENABLED' : 'DISABLED'} (backend: ${res.data.backend}, TTL: ${res.data.ttlSeconds}s).`,
      });
      onStateChanged?.();
    } catch (err) {
      setMessage({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  }

  const idxStatus = optimizations?.indexes;
  const cacheStatus = optimizations?.cache;

  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Controlled Bottleneck Simulation Lab (Demo-Only)</h2>
            <p className="card-subtitle">
              All simulations are disabled by default and restricted to the isolated demo environment.
            </p>
          </div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            <span className={`pill ${bottlenecks?.activeCount > 0 ? 'pill-danger' : 'pill-ok'}`}>
              Active Simulations: {bottlenecks?.activeCount ?? 0}
            </span>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={busy || !adminToken}
              onClick={handleResetAll}
            >
              Reset All Simulations
            </button>
          </div>
        </div>

        {!adminToken && (
          <div className="pill pill-warn" style={{ marginBottom: '14px', display: 'inline-flex' }}>
            Unlock Admin Controls in the top bar (default: pedp_local_admin_token) to toggle simulations.
          </div>
        )}

        {message && (
          <div
            className={message.type === 'error' ? 'banner-error' : 'pill pill-ok'}
            style={{ marginBottom: '14px', display: 'block', padding: '10px 14px', borderRadius: '8px' }}
          >
            {message.text}
          </div>
        )}

        {draft && (
          <div className="grid-3">
            {SIM_META.map((sim) => {
              const cfg = draft[sim.key];
              const isEnabled = Boolean(cfg?.enabled);
              return (
                <div
                  key={sim.key}
                  className="kpi-card"
                  style={{
                    borderColor: isEnabled ? 'rgba(239, 68, 68, 0.55)' : undefined,
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-between',
                    gap: '10px',
                  }}
                >
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                      <strong style={{ fontSize: '14px' }}>{sim.title}</strong>
                      <span className={`pill ${isEnabled ? 'pill-danger' : 'pill'}`}>
                        {isEnabled ? 'ACTIVE' : 'OFF'}
                      </span>
                    </div>
                    <p style={{ fontSize: '12px', color: '#94a3b8', margin: '6px 0 10px' }}>
                      {sim.description}
                    </p>

                    <div className="form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(100px, 1fr))' }}>
                      {sim.fields.map((f) => (
                        <div className="field" key={f.name}>
                          <label>{f.label}</label>
                          {f.options ? (
                            <select
                              value={cfg[f.name]}
                              onChange={(e) =>
                                setDraft((prev) => ({
                                  ...prev,
                                  [sim.key]: { ...prev[sim.key], [f.name]: Number(e.target.value) },
                                }))
                              }
                            >
                              {f.options.map((opt) => (
                                <option key={opt} value={opt}>
                                  HTTP {opt}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <input
                              type="number"
                              min={f.min}
                              max={f.max}
                              value={cfg[f.name]}
                              onChange={(e) =>
                                setDraft((prev) => ({
                                  ...prev,
                                  [sim.key]: { ...prev[sim.key], [f.name]: Number(e.target.value) },
                                }))
                              }
                            />
                          )}
                        </div>
                      ))}
                    </div>
                  </div>

                  <div style={{ display: 'flex', gap: '8px' }}>
                    <button
                      type="button"
                      className={`btn btn-sm ${isEnabled ? 'btn-danger' : 'btn-primary'}`}
                      style={{ flex: 1 }}
                      disabled={busy || !adminToken}
                      onClick={() => applySimulation(sim.key, { ...cfg, enabled: !isEnabled })}
                    >
                      {isEnabled ? 'Disable Simulation' : 'Enable Simulation'}
                    </button>
                    {isEnabled && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy || !adminToken}
                        onClick={() => applySimulation(sim.key, { ...cfg, enabled: true })}
                      >
                        Update
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="grid-2">
        <div className="card">
          <div className="card-header">
            <div>
              <h3 className="card-title">Optimization 1: PostgreSQL Performance Indexes</h3>
              <p className="card-subtitle">
                Drop secondary indexes to demonstrate table scans, then restore to prove indexing gains.
              </p>
            </div>
            <span className={`pill ${idxStatus?.allIndexesEnabled ? 'pill-ok' : 'pill-warn'}`}>
              {idxStatus ? `${idxStatus.presentCount}/${idxStatus.totalCount} Present` : 'Loading...'}
            </span>
          </div>

          {idxStatus?.samplePlan && (
            <div className="code-box" style={{ marginBottom: '12px' }}>
              {`EXPLAIN ANALYZE (claims WHERE claim_status='APPROVED' ORDER BY submission_date DESC LIMIT 20)\nPlan Node: ${idxStatus.samplePlan.nodeType} | Execution: ${idxStatus.samplePlan.executionTimeMs} ms | Planning: ${idxStatus.samplePlan.planningTimeMs} ms`}
            </div>
          )}

          <div style={{ display: 'flex', gap: '10px' }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy || !adminToken || idxStatus?.allIndexesEnabled}
              onClick={() => handleToggleIndexes(true)}
            >
              Restore All Indexes
            </button>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={busy || !adminToken || idxStatus?.presentCount === 0}
              onClick={() => handleToggleIndexes(false)}
            >
              Drop Secondary Indexes (Demo Slow Scan)
            </button>
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <div>
              <h3 className="card-title">Optimization 2: Financial Report Caching</h3>
              <p className="card-subtitle">
                Caches heavy SQL aggregations on GET /api/reports/financial (Redis when enabled, or in-memory TTL fallback).
              </p>
            </div>
            <span className={`pill ${cacheStatus?.enabled ? 'pill-ok' : 'pill'}`}>
              {cacheStatus?.enabled ? `ENABLED (${cacheStatus.backend})` : 'DISABLED'}
            </span>
          </div>

          {cacheStatus && (
            <div className="kpi-grid" style={{ marginBottom: '12px' }}>
              <div className="kpi-card">
                <div className="kpi-label">Cache Hit Rate</div>
                <div className="kpi-value" style={{ fontSize: '20px', color: '#4ade80' }}>
                  {cacheStatus.hitRatePct}%
                </div>
                <div className="kpi-meta">
                  Hits {cacheStatus.hits} · Misses {cacheStatus.misses}
                </div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">TTL &amp; Invalidations</div>
                <div className="kpi-value" style={{ fontSize: '20px' }}>
                  {cacheStatus.ttlSeconds}s
                </div>
                <div className="kpi-meta">Auto-invalidations: {cacheStatus.invalidations}</div>
              </div>
            </div>
          )}

          <button
            type="button"
            className={`btn btn-sm ${cacheStatus?.enabled ? 'btn-danger' : 'btn-primary'}`}
            disabled={busy || !adminToken}
            onClick={() => handleToggleCache(!cacheStatus?.enabled)}
          >
            {cacheStatus?.enabled ? 'Disable Report Caching' : 'Enable Report Caching (30s TTL)'}
          </button>
        </div>
      </div>
    </section>
  );
}
