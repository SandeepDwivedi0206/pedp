import React, { useState } from 'react';
import { apiClient } from '../../api/client';

const SITES = [
  'datadoghq.com',
  'us3.datadoghq.com',
  'us5.datadoghq.com',
  'datadoghq.eu',
  'ap1.datadoghq.com',
  'ddog-gov.com',
];

export default function ProviderManagementPanel({ providers = [], adminToken, onChanged }) {
  const [form, setForm] = useState({
    providerKey: 'datadog-primary',
    providerType: 'datadog',
    displayName: 'Datadog Primary',
    site: 'datadoghq.com',
    orgName: '',
    apiKey: '',
    appKey: '',
  });
  const [busy, setBusy] = useState(false);
  const [checkingId, setCheckingId] = useState(null);
  const [statusMsg, setStatusMsg] = useState('');
  const [error, setError] = useState('');

  async function handleCreate(e) {
    e.preventDefault();
    if (!adminToken) {
      setError('Unlock admin controls in the top bar before configuring providers.');
      return;
    }
    setBusy(true);
    setError('');
    setStatusMsg('');
    try {
      await apiClient.createObservabilityProvider(
        {
          providerKey: form.providerKey.trim(),
          providerType: form.providerType,
          displayName: form.displayName.trim(),
          site: form.site,
          credentials: { apiKey: form.apiKey.trim(), appKey: form.appKey.trim() },
          config: { orgName: form.orgName.trim() || undefined },
        },
        adminToken
      );
      setForm((prev) => ({ ...prev, apiKey: '', appKey: '' }));
      setStatusMsg('Observability provider created with AES-256-GCM encrypted credentials.');
      onChanged?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleHealthCheck(providerKey) {
    if (!adminToken) {
      setError('Unlock admin controls to run a live provider health check.');
      return;
    }
    setCheckingId(providerKey);
    setError('');
    try {
      const res = await apiClient.checkObservabilityProviderHealth(providerKey, adminToken);
      const h = res.data?.health;
      setStatusMsg(
        `Provider ${providerKey} health: ${h?.status || 'unknown'} (${h?.latencyMs ?? 0}ms)${h?.error ? ` — ${h.error}` : ''}`
      );
      onChanged?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setCheckingId(null);
    }
  }

  async function handleArchive(providerKey) {
    if (!adminToken) return;
    setError('');
    try {
      await apiClient.deleteObservabilityProvider(providerKey, adminToken);
      setStatusMsg(`Provider ${providerKey} archived.`);
      onChanged?.();
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <section className="card">
      <div className="card-header">
        <div>
          <h3 className="card-title">Observability Providers</h3>
          <p className="card-subtitle">
            Credentials are encrypted at rest with P1 AES-256-GCM or referenced via <code>env:VAR_NAME</code> and never returned by the API.
          </p>
        </div>
      </div>

      {error && <div className="banner-error">{error}</div>}
      {statusMsg && <div className="pill pill-ok" style={{ marginBottom: '12px' }}>{statusMsg}</div>}

      <div style={{ overflowX: 'auto', marginBottom: '16px' }}>
        <table className="data-table">
          <thead>
            <tr>
              <th>Provider Key</th>
              <th>Type</th>
              <th>Site / Region</th>
              <th>Credentials</th>
              <th>Health</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {providers.length === 0 ? (
              <tr>
                <td colSpan={6} style={{ textAlign: 'center', color: 'var(--text-secondary)' }}>
                  No observability providers configured yet. Add a Datadog provider below.
                </td>
              </tr>
            ) : (
              providers.map((p) => (
                <tr key={p.id}>
                  <td className="mono">{p.providerKey}</td>
                  <td><span className="pill pill-info">{p.providerType}</span></td>
                  <td className="mono">{p.site}</td>
                  <td style={{ fontSize: '12px' }}>
                    API: <code>{p.credentials?.apiKey?.mode || 'unset'}</code> · APP:{' '}
                    <code>{p.credentials?.appKey?.mode || 'unset'}</code>
                  </td>
                  <td>
                    <span
                      className={`pill ${
                        p.healthStatus === 'healthy'
                          ? 'pill-ok'
                          : p.healthStatus === 'degraded'
                            ? 'pill-warn'
                            : p.healthStatus === 'unhealthy'
                              ? 'pill-danger'
                              : ''
                      }`}
                    >
                      {p.healthStatus}
                    </span>
                  </td>
                  <td style={{ display: 'flex', gap: '6px' }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={checkingId === p.providerKey}
                      onClick={() => handleHealthCheck(p.providerKey)}
                    >
                      {checkingId === p.providerKey ? 'Checking…' : 'Health Check'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={() => handleArchive(p.providerKey)}
                    >
                      Archive
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <form onSubmit={handleCreate} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '10px' }}>
        <label className="form-field">
          <span>Provider Key</span>
          <input
            type="text"
            className="input"
            value={form.providerKey}
            onChange={(e) => setForm({ ...form, providerKey: e.target.value })}
            required
          />
        </label>
        <label className="form-field">
          <span>Display Name</span>
          <input
            type="text"
            className="input"
            value={form.displayName}
            onChange={(e) => setForm({ ...form, displayName: e.target.value })}
            required
          />
        </label>
        <label className="form-field">
          <span>Datadog Site (Allowlisted)</span>
          <select
            className="input"
            value={form.site}
            onChange={(e) => setForm({ ...form, site: e.target.value })}
          >
            {SITES.map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
        </label>
        <label className="form-field">
          <span>API Key (or env:DD_API_KEY)</span>
          <input
            type="password"
            className="input"
            value={form.apiKey}
            onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
            placeholder="env:DD_API_KEY or key"
            required
          />
        </label>
        <label className="form-field">
          <span>App Key (or env:DD_APP_KEY)</span>
          <input
            type="password"
            className="input"
            value={form.appKey}
            onChange={(e) => setForm({ ...form, appKey: e.target.value })}
            placeholder="env:DD_APP_KEY or key"
            required
          />
        </label>
        <div style={{ display: 'flex', alignItems: 'flex-end' }}>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Saving…' : 'Register Provider'}
          </button>
        </div>
      </form>
    </section>
  );
}
