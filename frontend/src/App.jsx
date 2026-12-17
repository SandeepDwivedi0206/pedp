import React, { useCallback, useEffect, useState } from 'react';
import { apiClient } from './api/client';
import Navbar from './components/Navbar';
import ExecutiveOverview from './components/ExecutiveOverview';
import TestRunnerPanel from './components/TestRunnerPanel';
import ApiPerformanceSection from './components/ApiPerformanceSection';
import InfrastructureSection from './components/InfrastructureSection';
import PerformanceTrendsSection from './components/PerformanceTrendsSection';
import BottleneckAnalysisSection from './components/BottleneckAnalysisSection';
import BottleneckControlsPanel from './components/BottleneckControlsPanel';
import TestHistorySection from './components/TestHistorySection';
import AppConfigPanel from './components/AppConfigPanel';
import ObservabilityDashboard from './components/observability/ObservabilityDashboard';
import PerformanceIntelligenceDashboard from './components/intelligence/PerformanceIntelligenceDashboard';

const TABS = [
  { id: 'all', label: 'Executive Overview', icon: 'grid' },
  { id: 'apps', label: 'Configure Applications', icon: 'sliders' },
  { id: 'runner', label: 'Live Test Runner', icon: 'play' },
  { id: 'observability', label: 'Observability & APM', icon: 'activity' },
  { id: 'intelligence', label: 'Performance Intelligence', icon: 'shield' },
  { id: 'api', label: 'API Performance', icon: 'zap' },
  { id: 'trends', label: 'Live Trends', icon: 'activity' },
  { id: 'infra', label: 'Infrastructure & DB', icon: 'server' },
  { id: 'bottlenecks', label: 'Bottleneck Lab & AI Verdict', icon: 'shield' },
  { id: 'history', label: 'History & Reports', icon: 'archive' },
];

function NavIcon({ name }) {
  const props = {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
  };
  switch (name) {
    case 'grid':
      return (
        <svg {...props}>
          <rect x="3" y="3" width="7" height="7" rx="1" />
          <rect x="14" y="3" width="7" height="7" rx="1" />
          <rect x="3" y="14" width="7" height="7" rx="1" />
          <rect x="14" y="14" width="7" height="7" rx="1" />
        </svg>
      );
    case 'sliders':
      return (
        <svg {...props}>
          <line x1="4" y1="21" x2="4" y2="14" />
          <line x1="4" y1="10" x2="4" y2="3" />
          <line x1="12" y1="21" x2="12" y2="12" />
          <line x1="12" y1="8" x2="12" y2="3" />
          <line x1="20" y1="21" x2="20" y2="16" />
          <line x1="20" y1="12" x2="20" y2="3" />
          <line x1="1" y1="14" x2="7" y2="14" />
          <line x1="9" y1="8" x2="15" y2="8" />
          <line x1="17" y1="16" x2="23" y2="16" />
        </svg>
      );
    case 'play':
      return (
        <svg {...props}>
          <polygon points="6 3 20 12 6 21 6 3" />
        </svg>
      );
    case 'zap':
      return (
        <svg {...props}>
          <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
        </svg>
      );
    case 'activity':
      return (
        <svg {...props}>
          <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
        </svg>
      );
    case 'server':
      return (
        <svg {...props}>
          <rect x="2" y="3" width="20" height="8" rx="2" />
          <rect x="2" y="13" width="20" height="8" rx="2" />
          <line x1="6" y1="7" x2="6.01" y2="7" />
          <line x1="6" y1="17" x2="6.01" y2="17" />
        </svg>
      );
    case 'shield':
      return (
        <svg {...props}>
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
        </svg>
      );
    default:
      return (
        <svg {...props}>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
          <line x1="16" y1="13" x2="8" y2="13" />
          <line x1="16" y1="17" x2="8" y2="17" />
        </svg>
      );
  }
}

export default function App() {
  const [activeTab, setActiveTab] = useState('all');
  const [theme, setTheme] = useState(() => localStorage.getItem('pedp_theme') || 'dark');
  const [polling, setPolling] = useState(true);
  const [health, setHealth] = useState(null);
  const [metrics, setMetrics] = useState(null);
  const [scenarios, setScenarios] = useState([]);
  const [apps, setApps] = useState([]);
  const [selectedAppId, setSelectedAppId] = useState('sample-billing');
  const [runs, setRuns] = useState([]);
  const [activeRun, setActiveRun] = useState(null);
  const [selectedRunId, setSelectedRunId] = useState('');
  const [selectedRunDetail, setSelectedRunDetail] = useState(null);
  const [error, setError] = useState(null);
  const [stoppingHud, setStoppingHud] = useState(false);
  const [adminToken, setAdminToken] = useState(() => sessionStorage.getItem('pedp_admin_token') || '');

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('pedp_theme', theme);
  }, [theme]);

  const handleAdminTokenChange = useCallback((token) => {
    setAdminToken(token);
    if (token) {
      sessionStorage.setItem('pedp_admin_token', token);
    } else {
      sessionStorage.removeItem('pedp_admin_token');
    }
  }, []);

  const fetchDashboardData = useCallback(async () => {
    try {
      const [h, m, r] = await Promise.all([
        apiClient.getHealth(),
        apiClient.getMetrics(),
        apiClient.getRuns(),
      ]);
      setHealth(h);
      setMetrics(m);
      setRuns(r.data || []);
      setActiveRun(r.activeRun || null);
      setSelectedRunId((prev) => {
        if (prev && (r.data || []).some((x) => x.runId === prev)) return prev;
        return r.data?.[0]?.runId || '';
      });
      setError(null);
    } catch (err) {
      setError(`Backend connection issue: ${err.message}`);
    }
  }, []);

  const fetchApps = useCallback(() => {
    apiClient
      .getApps()
      .then((res) => setApps(res.data || []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    apiClient
      .getScenarios()
      .then((res) => setScenarios(res.data || []))
      .catch(() => {});
    fetchApps();
    fetchDashboardData();
  }, [fetchApps, fetchDashboardData]);

  // Poll faster (1.5s) while a test is actively running so live telemetry streams smoothly
  const pollIntervalMs = activeRun ? 1500 : 3000;
  useEffect(() => {
    if (!polling) return undefined;
    const timer = setInterval(fetchDashboardData, pollIntervalMs);
    return () => clearInterval(timer);
  }, [polling, pollIntervalMs, fetchDashboardData]);

  useEffect(() => {
    if (!selectedRunId) {
      setSelectedRunDetail(null);
      return;
    }
    let cancelled = false;
    apiClient
      .getRunDetail(selectedRunId)
      .then((res) => {
        if (!cancelled) setSelectedRunDetail(res.data);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [selectedRunId, runs.length, activeRun?.status]);

  async function handleHudStop() {
    if (!activeRun || !adminToken) return;
    setStoppingHud(true);
    try {
      await apiClient.stopRun(activeRun.runId, adminToken);
      await fetchDashboardData();
    } catch (err) {
      setError(err.message);
    } finally {
      setStoppingHud(false);
    }
  }

  const selectedRun = runs.find((r) => r.runId === selectedRunId) || selectedRunDetail;
  const activeSimCount = metrics?.bottlenecks?.activeCount || 0;
  const currentTabLabel = TABS.find((t) => t.id === activeTab)?.label || 'Executive Overview';

  return (
    <div className="app-layout">
      <aside className="sidebar" aria-label="Primary navigation">
        <div className="sidebar-brand">
          <div className="brand-mark">PEDP</div>
          <div>
            <h1 className="brand-title">PEDP Observatory</h1>
            <p className="brand-subtitle">Performance Engineering Suite</p>
          </div>
        </div>

        <div>
          <div className="sidebar-section-label">Observability Views</div>
          <nav className="sidebar-nav">
            {TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                className={`nav-item ${activeTab === tab.id ? 'active' : ''}`}
                onClick={() => setActiveTab(tab.id)}
              >
                <span className="nav-item-left">
                  <NavIcon name={tab.icon} />
                  <span>{tab.label}</span>
                </span>
                {tab.id === 'runner' && activeRun && (
                  <span className="pill pill-info" style={{ padding: '2px 7px', fontSize: '10px' }}>
                    LIVE
                  </span>
                )}
                {tab.id === 'bottlenecks' && activeSimCount > 0 && (
                  <span className="pill pill-danger" style={{ padding: '2px 7px', fontSize: '10px' }}>
                    {activeSimCount}
                  </span>
                )}
                {tab.id === 'history' && runs.length > 0 && (
                  <span className="mono" style={{ fontSize: '11px', opacity: 0.7 }}>
                    {runs.length}
                  </span>
                )}
              </button>
            ))}
          </nav>
        </div>

        <div className="sidebar-footer">
          <div style={{ fontWeight: 700, color: 'var(--text-primary)' }}>100% Synthetic &amp; Measured</div>
          <div>
            Billing API · PostgreSQL 16 · JMeter 5.6.3 · Datadog / Local Fallback
          </div>
        </div>
      </aside>

      <div className="app-workspace">
        <Navbar
          pageTitle={currentTabLabel}
          health={health}
          metrics={metrics}
          polling={polling}
          pollIntervalMs={pollIntervalMs}
          onTogglePolling={() => setPolling((p) => !p)}
          onRefresh={fetchDashboardData}
          adminToken={adminToken}
          onAdminTokenChange={handleAdminTokenChange}
          theme={theme}
          onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        />

        <main className="main-content">
          {error && <div className="banner-error">{error}</div>}

          {activeRun && (
            <section className="live-hud" aria-label="Live test execution status">
              <div className="live-hud-top">
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                  <span className="pill pill-info">
                    <span className="dot dot-pulse" />
                    LIVE EXECUTION IN PROGRESS
                  </span>
                  <strong className="mono" style={{ fontSize: '13.5px' }}>
                    {activeRun.runId}
                  </strong>
                  <span className="pill">{activeRun.scenario}</span>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <span className="mono" style={{ fontSize: '13px', fontWeight: 700, color: 'var(--accent)' }}>
                    {activeRun.progress?.percentComplete ?? 0}% complete
                  </span>
                  {adminToken && (
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={stoppingHud}
                      onClick={handleHudStop}
                    >
                      {stoppingHud ? 'Stopping…' : 'Stop Run'}
                    </button>
                  )}
                </div>
              </div>

              <div className="progress-track">
                <div
                  className="progress-fill"
                  style={{ width: `${Math.min(100, activeRun.progress?.percentComplete ?? 4)}%` }}
                />
              </div>

              <div className="live-hud-stats">
                <div className="live-stat">
                  <div className="live-stat-label">Active / Target VUs</div>
                  <div className="live-stat-val">
                    {activeRun.progress?.activeUsers ?? 0} / {activeRun.config?.users ?? 0}
                  </div>
                </div>
                <div className="live-stat">
                  <div className="live-stat-label">Requests Completed</div>
                  <div className="live-stat-val">
                    {Number(activeRun.progress?.completedRequests ?? 0).toLocaleString()}
                  </div>
                </div>
                <div className="live-stat">
                  <div className="live-stat-label">Live API P95</div>
                  <div className="live-stat-val" style={{ color: 'var(--accent)' }}>
                    {metrics?.http?.p95Ms ?? 0} ms
                  </div>
                </div>
                <div className="live-stat">
                  <div className="live-stat-label">Live Error Rate</div>
                  <div
                    className="live-stat-val"
                    style={{
                      color: (metrics?.http?.errorRatePercent ?? 0) > 1 ? 'var(--danger)' : 'var(--success)',
                    }}
                  >
                    {metrics?.http?.errorRatePercent ?? 0}%
                  </div>
                </div>
                <div className="live-stat">
                  <div className="live-stat-label">Process CPU</div>
                  <div className="live-stat-val">{metrics?.process?.cpu?.percent ?? 0}%</div>
                </div>
              </div>
            </section>
          )}

          {activeTab === 'apps' && (
            <AppConfigPanel
              apps={apps}
              adminToken={adminToken}
              onAppsChanged={fetchApps}
              onSelectAppForTest={(appId) => {
                setSelectedAppId(appId);
                setActiveTab('runner');
              }}
            />
          )}

          {activeTab === 'observability' && (
            <ObservabilityDashboard
              apps={apps}
              runs={runs}
              selectedRunId={selectedRunId}
              onSelectRun={(id) => setSelectedRunId(id)}
              adminToken={adminToken}
            />
          )}

          {activeTab === 'intelligence' && (
            <PerformanceIntelligenceDashboard
              apps={apps}
              runs={runs}
              selectedRunId={selectedRunId}
              onSelectRun={(id) => setSelectedRunId(id)}
              adminToken={adminToken}
            />
          )}

          {(activeTab === 'all' || activeTab === 'runner') && (
            <ExecutiveOverview activeRun={activeRun} selectedRun={selectedRun} metrics={metrics} />
          )}

          {(activeTab === 'all' || activeTab === 'runner') && (
            <TestRunnerPanel
              scenarios={scenarios}
              apps={apps}
              selectedAppId={selectedAppId}
              onSelectAppId={setSelectedAppId}
              activeRun={activeRun}
              adminToken={adminToken}
              onRunChanged={(newId) => {
                if (newId) setSelectedRunId(newId);
                fetchDashboardData();
              }}
            />
          )}

          {(activeTab === 'all' || activeTab === 'api') && (
            <ApiPerformanceSection selectedRun={selectedRun} metrics={metrics} />
          )}

          {(activeTab === 'all' || activeTab === 'trends') && (
            <PerformanceTrendsSection selectedRunDetail={selectedRunDetail} metrics={metrics} />
          )}

          {(activeTab === 'all' || activeTab === 'infra') && (
            <InfrastructureSection health={health} metrics={metrics} />
          )}

          {(activeTab === 'all' || activeTab === 'bottlenecks') && (
            <>
              <BottleneckAnalysisSection selectedRun={selectedRun} />
              <BottleneckControlsPanel adminToken={adminToken} onStateChanged={fetchDashboardData} />
            </>
          )}

          {(activeTab === 'all' || activeTab === 'history') && (
            <TestHistorySection
              runs={runs}
              selectedRunId={selectedRunId}
              onSelectRun={(id) => setSelectedRunId(id)}
            />
          )}
        </main>

        <footer className="footer">
          <span>Performance Engineering Demo Platform (PEDP) · 100% Synthetic Billing Data</span>
          <span>All charts render measured telemetry from /api/metrics &amp; jmeter/results/*.jtl</span>
        </footer>
      </div>
    </div>
  );
}
