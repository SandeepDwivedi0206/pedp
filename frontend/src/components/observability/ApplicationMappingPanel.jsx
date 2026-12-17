import React, { useState } from 'react';
import { apiClient } from '../../api/client';

export default function ApplicationMappingPanel({
  apps = [],
  providers = [],
  mappings = [],
  adminToken,
  onChanged,
}) {
  const [form, setForm] = useState({
    providerKey: providers[0]?.providerKey || 'datadog-primary',
    applicationId: apps[0]?.id || 'sample-billing',
    environmentId: '',
    providerService: 'pedp-billing-api',
    providerEnv: 'performance-demo',
    infraHosts: '',
    targetDbInstance: '',
    targetDbName: 'pedp_billing',
    runtimeInstrumented: true,
    customTagsCsv: '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');

  async function handleSubmit(e) {
    e.preventDefault();
    if (!adminToken) {
      setError('Unlock admin controls to create application/environment mappings.');
      return;
    }
    setBusy(true);
    setError('');
    setMsg('');
    try {
      const infraEntities = form.infraHosts
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((name) => ({ type: 'host', name, tagKey: 'host' }));

      const customTags = {};
      for (const pair of form.customTagsCsv.split(',')) {
        const idx = pair.indexOf(':');
        if (idx > 0) {
          customTags[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
        }
      }

      await apiClient.createObservabilityMapping(
        {
          providerKey: form.providerKey || providers[0]?.providerKey,
          applicationId: form.applicationId,
          environmentId: form.environmentId || null,
          providerService: form.providerService.trim(),
          providerEnv: form.providerEnv.trim(),
          infraEntities,
          dbConfig: {
            engine: 'postgresql',
            targetDbInstance: form.targetDbInstance.trim() || null,
            targetDbName: form.targetDbName.trim() || null,
          },
          runtimeConfig: {
            runtime: 'nodejs',
            instrumented: Boolean(form.runtimeInstrumented),
          },
          customTags,
        },
        adminToken
      );
      setMsg('Application observability mapping saved.');
      onChanged?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(mappingKey) {
    if (!adminToken) return;
    try {
      await apiClient.deleteObservabilityMapping(mappingKey, adminToken);
      onChanged?.();
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <section className="card">
      <div className="card-header">
        <div>
          <h3 className="card-title">Application &amp; Environment Telemetry Mappings</h3>
          <p className="card-subtitle">
            Associate PEDP applications/environments to Datadog services, multiple hosts/containers, target PostgreSQL instances, and Node.js runtime tags.
          </p>
        </div>
      </div>

      {error && <div className="banner-error">{error}</div>}
      {msg && <div className="pill pill-ok" style={{ marginBottom: '12px' }}>{msg}</div>}

      <div style={{ overflowX: 'auto', marginBottom: '16px' }}>
        <table className="data-table">
          <thead>
            <tr>
              <th>PEDP App / Env</th>
              <th>Provider</th>
              <th>Datadog Service / Env</th>
              <th>Infra Entities</th>
              <th>Target App DB</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {mappings.length === 0 ? (
              <tr>
                <td colSpan={6} style={{ textAlign: 'center', color: 'var(--text-secondary)' }}>
                  No mappings configured yet. Map a PEDP application to a provider service below.
                </td>
              </tr>
            ) : (
              mappings.map((m) => (
                <tr key={m.id}>
                  <td className="mono">{m.applicationId} / {m.environmentId || 'all-envs'}</td>
                  <td><span className="pill">{m.providerKey || `#${m.providerId}`}</span></td>
                  <td className="mono">{m.providerService} ({m.providerEnv})</td>
                  <td>{(m.infraEntities || []).length} entity(ies)</td>
                  <td className="mono">{m.dbConfig?.targetDbInstance || m.dbConfig?.targetDbName || 'auto-scoped'}</td>
                  <td>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={() => handleDelete(m.mappingKey)}
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <form onSubmit={handleSubmit} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(185px, 1fr))', gap: '10px' }}>
        <label className="form-field">
          <span>Provider</span>
          <select
            className="input"
            value={form.providerKey}
            onChange={(e) => setForm({ ...form, providerKey: e.target.value })}
          >
            {providers.map((p) => (
              <option key={p.id} value={p.providerKey}>{p.providerKey} ({p.site})</option>
            ))}
          </select>
        </label>
        <label className="form-field">
          <span>PEDP Application</span>
          <select
            className="input"
            value={form.applicationId}
            onChange={(e) => setForm({ ...form, applicationId: e.target.value })}
          >
            {apps.map((a) => (
              <option key={a.id} value={a.id}>{a.name} ({a.id})</option>
            ))}
          </select>
        </label>
        <label className="form-field">
          <span>Provider Service</span>
          <input
            type="text"
            className="input"
            value={form.providerService}
            onChange={(e) => setForm({ ...form, providerService: e.target.value })}
            required
          />
        </label>
        <label className="form-field">
          <span>Provider Env Tag</span>
          <input
            type="text"
            className="input"
            value={form.providerEnv}
            onChange={(e) => setForm({ ...form, providerEnv: e.target.value })}
            required
          />
        </label>
        <label className="form-field">
          <span>Infra Hosts (comma-sep)</span>
          <input
            type="text"
            className="input"
            value={form.infraHosts}
            onChange={(e) => setForm({ ...form, infraHosts: e.target.value })}
            placeholder="api-node-1, api-node-2"
          />
        </label>
        <label className="form-field">
          <span>Target App DB Instance</span>
          <input
            type="text"
            className="input"
            value={form.targetDbInstance}
            onChange={(e) => setForm({ ...form, targetDbInstance: e.target.value })}
            placeholder="billing-pg-staging"
          />
        </label>
        <label className="form-field">
          <span>Custom Tags (k:v,k2:v2)</span>
          <input
            type="text"
            className="input"
            value={form.customTagsCsv}
            onChange={(e) => setForm({ ...form, customTagsCsv: e.target.value })}
            placeholder="team:payments,tier:api"
          />
        </label>
        <div style={{ display: 'flex', alignItems: 'flex-end' }}>
          <button type="submit" className="btn btn-primary" disabled={busy || providers.length === 0}>
            {busy ? 'Saving…' : 'Create Mapping'}
          </button>
        </div>
      </form>
    </section>
  );
}
