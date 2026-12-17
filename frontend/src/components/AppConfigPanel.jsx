import React, { useState } from 'react';
import { apiClient } from '../api/client';

const EMPTY_ENDPOINT = { label: '', method: 'GET', path: '/api/items', weight: 50, body: '' };

export default function AppConfigPanel({ apps, adminToken, onAppsChanged, onSelectAppForTest }) {
  const [editingId, setEditingId] = useState(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [baseUrl, setBaseUrl] = useState('http://host.docker.internal:8080');
  const [healthPath, setHealthPath] = useState('/health');
  const [authHeader, setAuthHeader] = useState('');
  const [endpoints, setEndpoints] = useState([{ ...EMPTY_ENDPOINT }]);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const [connStatus, setConnStatus] = useState({});

  function resetForm() {
    setEditingId(null);
    setName('');
    setDescription('');
    setBaseUrl('http://host.docker.internal:8080');
    setHealthPath('/health');
    setAuthHeader('');
    setEndpoints([{ ...EMPTY_ENDPOINT }]);
  }

  function startEdit(app) {
    setEditingId(app.id);
    setName(app.name);
    setDescription(app.description || '');
    setBaseUrl(app.baseUrl);
    setHealthPath(app.healthPath || '/health');
    // Credentials are never returned by the API; leave blank on edit to preserve existing token
    setAuthHeader('');
    setEndpoints(
      (app.endpoints || []).map((ep) => ({
        label: ep.label || '',
        method: ep.method || 'GET',
        path: ep.path || '/',
        weight: ep.weight ?? 20,
        body: ep.body ? JSON.stringify(ep.body) : '',
      }))
    );
    setFeedback(null);
  }

  function updateEndpoint(idx, field, value) {
    setEndpoints((prev) => prev.map((ep, i) => (i === idx ? { ...ep, [field]: value } : ep)));
  }

  function addEndpointRow() {
    setEndpoints((prev) => [...prev, { label: '', method: 'GET', path: '/', weight: 25, body: '' }]);
  }

  function removeEndpointRow(idx) {
    setEndpoints((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== idx) : prev));
  }

  async function handleSave(e) {
    e.preventDefault();
    setBusy(true);
    setFeedback(null);
    try {
      const payload = {
        name,
        description,
        baseUrl,
        healthPath,
        headers: authHeader.trim() ? { Authorization: authHeader.trim() } : {},
        endpoints: endpoints.map((ep) => ({
          label: ep.label.trim() || `${ep.method} ${ep.path}`,
          method: ep.method,
          path: ep.path.trim(),
          weight: Number(ep.weight) || 10,
          ...(ep.body.trim() ? { body: ep.body.trim() } : {}),
        })),
      };

      if (editingId) {
        await apiClient.updateApp(editingId, payload, adminToken);
        setFeedback({ type: 'ok', text: `Updated application "${name}" successfully.` });
      } else {
        await apiClient.createApp(payload, adminToken);
        setFeedback({ type: 'ok', text: `Registered application "${name}". Ready to load-test!` });
      }
      resetForm();
      onAppsChanged();
    } catch (err) {
      const detailText = Array.isArray(err.details) ? ` (${err.details.join('; ')})` : '';
      setFeedback({ type: 'error', text: `${err.message}${detailText}` });
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(app) {
    setBusy(true);
    setFeedback(null);
    try {
      await apiClient.deleteApp(app.id, adminToken);
      setFeedback({ type: 'ok', text: `Deleted application "${app.name}".` });
      if (editingId === app.id) resetForm();
      onAppsChanged();
    } catch (err) {
      setFeedback({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  }

  async function handleTestConn(app) {
    setConnStatus((prev) => ({ ...prev, [app.id]: { testing: true } }));
    try {
      const res = await apiClient.testAppConnection(app.id, adminToken);
      setConnStatus((prev) => ({ ...prev, [app.id]: res.data }));
    } catch (err) {
      setConnStatus((prev) => ({
        ...prev,
        [app.id]: { reachable: false, error: err.message },
      }));
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Configured Target Applications</h2>
            <p className="card-subtitle">
              Register any local, Docker, or staging non-production REST application to run live load tests,
              automated bottleneck verdicts, and 14-section executive reports.
            </p>
          </div>
          <span className="pill pill-info">{apps.length} registered</span>
        </div>

        <div className="grid-2">
          {apps.map((app) => {
            const st = connStatus[app.id];
            return (
              <div key={app.id} className="kpi-card kpi-accent-indigo" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
                  <div>
                    <strong style={{ fontSize: '15px' }}>{app.name}</strong>
                    <div className="mono" style={{ fontSize: '12px', color: 'var(--accent)', marginTop: '2px' }}>
                      {app.baseUrl}
                    </div>
                  </div>
                  <span className={`pill ${app.builtIn ? 'pill-info' : 'pill-ok'}`}>
                    {app.builtIn ? 'Built-In' : 'Custom App'}
                  </span>
                </div>

                {app.description && (
                  <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)' }}>{app.description}</div>
                )}

                <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                  Health: <code>{app.healthPath}</code> · Endpoints: <strong>{app.endpoints?.length || 0}</strong>
                </div>

                {st && (
                  <div className={`pill ${st.testing ? 'pill-info' : st.reachable ? 'pill-ok' : 'pill-danger'}`}>
                    {st.testing
                      ? 'Testing connection…'
                      : st.reachable
                        ? `Reachable · HTTP ${st.statusCode} · ${st.latencyMs} ms`
                        : `Unreachable · ${st.error || `HTTP ${st.statusCode}`}`}
                  </div>
                )}

                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: 'auto', paddingTop: '6px' }}>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => onSelectAppForTest(app.id)}
                  >
                    Run Test →
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!adminToken}
                    onClick={() => handleTestConn(app)}
                    title={!adminToken ? 'Unlock Admin Controls to test connection' : 'Ping health endpoint'}
                  >
                    Test Connection
                  </button>
                  {!app.builtIn && (
                    <>
                      <button type="button" className="btn btn-sm" onClick={() => startEdit(app)}>
                        Edit
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        disabled={busy || !adminToken}
                        onClick={() => handleDelete(app)}
                      >
                        Delete
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              {editingId ? 'Edit Target Application' : 'Add New Target Application'}
            </h2>
            <p className="card-subtitle">
              Tip: For an app running on your local machine outside Docker, use{' '}
              <code>http://host.docker.internal:&lt;port&gt;</code> as the Base URL. Never target production.
            </p>
          </div>
          {!adminToken && (
            <span className="pill pill-warn">Unlock Admin Controls in top bar to save applications</span>
          )}
        </div>

        {feedback && (
          <div
            className={feedback.type === 'error' ? 'banner-error' : 'banner-info'}
            style={{ marginBottom: '14px' }}
          >
            {feedback.text}
          </div>
        )}

        <form onSubmit={handleSave} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div className="form-grid">
            <div className="field">
              <label htmlFor="app-name">Application Name</label>
              <input
                id="app-name"
                type="text"
                required
                placeholder="e.g. Orders Staging API"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>

            <div className="field">
              <label htmlFor="app-baseurl">Base URL (HTTP/HTTPS)</label>
              <input
                id="app-baseurl"
                type="url"
                required
                placeholder="http://host.docker.internal:8080"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
              />
            </div>

            <div className="field">
              <label htmlFor="app-health">Health Check Path</label>
              <input
                id="app-health"
                type="text"
                required
                placeholder="/health"
                value={healthPath}
                onChange={(e) => setHealthPath(e.target.value)}
              />
            </div>

            <div className="field">
              <label htmlFor="app-auth">Optional Authorization Header</label>
              <input
                id="app-auth"
                type="password"
                placeholder={
                  editingId
                    ? 'Leave blank to keep existing token, or enter new token / env:VAR_NAME'
                    : 'Bearer <staging-token> or env:STAGING_AUTH_TOKEN'
                }
                value={authHeader}
                onChange={(e) => setAuthHeader(e.target.value)}
              />
            </div>
          </div>

          <div className="field">
            <label htmlFor="app-desc">Description (Optional)</label>
            <input
              id="app-desc"
              type="text"
              placeholder="Short summary of the service under test"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>

          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
              <span className="kpi-label">Weighted API Endpoints</span>
              <button type="button" className="btn btn-sm" onClick={addEndpointRow}>
                + Add Endpoint
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {endpoints.map((ep, idx) => (
                <div
                  key={idx}
                  className="finding-item"
                  style={{ display: 'grid', gridTemplateColumns: '110px 1.6fr 90px 1.2fr 1.6fr auto', gap: '8px', alignItems: 'end' }}
                >
                  <div className="field">
                    <label>Method</label>
                    <select
                      value={ep.method}
                      onChange={(e) => updateEndpoint(idx, 'method', e.target.value)}
                    >
                      {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => (
                        <option key={m} value={m}>{m}</option>
                      ))}
                    </select>
                  </div>

                  <div className="field">
                    <label>Path</label>
                    <input
                      type="text"
                      required
                      placeholder="/api/orders?limit=20"
                      value={ep.path}
                      onChange={(e) => updateEndpoint(idx, 'path', e.target.value)}
                    />
                  </div>

                  <div className="field">
                    <label>Weight</label>
                    <input
                      type="number"
                      min={1}
                      max={100}
                      value={ep.weight}
                      onChange={(e) => updateEndpoint(idx, 'weight', e.target.value)}
                    />
                  </div>

                  <div className="field">
                    <label>Label (Optional)</label>
                    <input
                      type="text"
                      placeholder="List Orders"
                      value={ep.label}
                      onChange={(e) => updateEndpoint(idx, 'label', e.target.value)}
                    />
                  </div>

                  <div className="field">
                    <label>JSON Body (POST/PUT)</label>
                    <input
                      type="text"
                      placeholder='{"key":"value"}'
                      value={ep.body}
                      onChange={(e) => updateEndpoint(idx, 'body', e.target.value)}
                    />
                  </div>

                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={endpoints.length <= 1}
                    onClick={() => removeEndpointRow(idx)}
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
          </div>

          <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
            <button type="submit" className="btn btn-primary" disabled={busy || !adminToken}>
              {editingId ? 'Save Changes' : 'Register Application'}
            </button>
            {editingId && (
              <button type="button" className="btn" onClick={resetForm}>
                Cancel Edit
              </button>
            )}
          </div>
        </form>
      </section>
    </div>
  );
}
