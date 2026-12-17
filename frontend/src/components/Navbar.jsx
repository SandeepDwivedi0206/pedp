import React, { useState } from 'react';

export default function Navbar({
  pageTitle,
  health,
  metrics,
  polling,
  pollIntervalMs,
  onTogglePolling,
  onRefresh,
  adminToken,
  onAdminTokenChange,
  theme,
  onToggleTheme,
}) {
  const [showAuth, setShowAuth] = useState(false);
  const [tokenDraft, setTokenDraft] = useState(adminToken || '');

  const healthy = health?.status === 'ok';
  const ddMode = metrics?.monitoring?.datadog?.mode || 'local-fallback';
  const ddEnabled = Boolean(metrics?.monitoring?.datadog?.enabled);
  const activeSimCount = metrics?.bottlenecks?.activeCount || 0;
  const pollLabel = pollIntervalMs === 1500 ? '1.5s' : '3s';

  function saveToken(e) {
    e.preventDefault();
    onAdminTokenChange(tokenDraft.trim());
    setShowAuth(false);
  }

  return (
    <header className="navbar">
      <div className="nav-context">
        <h2 className="nav-page-title">{pageTitle}</h2>
        <span className={`pill ${healthy ? 'pill-ok' : 'pill-danger'}`}>
          <span className={`dot ${healthy ? 'dot-pulse' : ''}`} />
          API: {healthy ? 'Healthy' : 'Unreachable'}
        </span>

        <span className={`pill ${ddEnabled ? 'pill-ok' : 'pill-info'}`}>
          Datadog: {ddMode}
        </span>

        {activeSimCount > 0 && (
          <span className="pill pill-danger">
            <span className="dot dot-pulse" />
            {activeSimCount} Bottleneck Active
          </span>
        )}
      </div>

      <div className="nav-controls">
        <button
          type="button"
          className="btn btn-sm"
          onClick={onTogglePolling}
          title="Toggle live telemetry polling"
        >
          <span
            className={`dot ${polling ? 'dot-pulse' : ''}`}
            style={{ color: polling ? '#22c55e' : '#94a3b8' }}
          />
          {polling ? `Live (${pollLabel})` : 'Paused'}
        </button>

        <button type="button" className="btn btn-sm" onClick={onRefresh}>
          Refresh
        </button>

        <button
          type="button"
          className="btn btn-sm"
          onClick={onToggleTheme}
          title="Switch between Dark and Light executive themes"
        >
          {theme === 'dark' ? 'Light Mode' : 'Dark Mode'}
        </button>

        <button
          type="button"
          className={`btn btn-sm ${adminToken ? 'btn-primary' : ''}`}
          onClick={() => setShowAuth((v) => !v)}
        >
          {adminToken ? 'Admin Unlocked' : 'Unlock Controls'}
        </button>
      </div>

      {showAuth && (
        <form onSubmit={saveToken} className="auth-drawer">
          <span style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
            Admin Token (<code>X-PEDP-Admin-Token</code>):
          </span>
          <input
            type="password"
            className="auth-input"
            value={tokenDraft}
            onChange={(e) => setTokenDraft(e.target.value)}
            placeholder="pedp_local_admin_token"
          />
          <button type="submit" className="btn btn-primary btn-sm">
            Apply
          </button>
          {import.meta.env.DEV && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setTokenDraft('pedp_local_admin_token');
                onAdminTokenChange('pedp_local_admin_token');
                setShowAuth(false);
              }}
            >
              Use Local Dev Token
            </button>
          )}
          {adminToken && (
            <button
              type="button"
              className="btn btn-danger btn-sm"
              onClick={() => {
                setTokenDraft('');
                onAdminTokenChange('');
                setShowAuth(false);
              }}
            >
              Lock
            </button>
          )}
        </form>
      )}
    </header>
  );
}
