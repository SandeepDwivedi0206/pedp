import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiClient } from '../../api/client';
import ProviderManagementPanel from './ProviderManagementPanel';
import ApplicationMappingPanel from './ApplicationMappingPanel';
import RunCorrelationPanel from './RunCorrelationPanel';
import ApplicationMetricsPanel from './ApplicationMetricsPanel';
import InfrastructureMetricsPanel from './InfrastructureMetricsPanel';
import DatabaseMetricsPanel from './DatabaseMetricsPanel';
import RuntimeMetricsPanel from './RuntimeMetricsPanel';
import DistributedTracesPanel from './DistributedTracesPanel';
import TelemetryHealthPanel from './TelemetryHealthPanel';

function fmtExec(val, suffix = '') {
  if (val === null || val === undefined) return 'Unavailable';
  return `${Number(val).toFixed(2)}${suffix}`;
}

export default function ObservabilityDashboard({
  apps = [],
  runs = [],
  selectedRunId,
  onSelectRun,
  adminToken,
}) {
  const [subView, setSubView] = useState('correlated'); // correlated | domains | traces | config | health
  const [providers, setProviders] = useState([]);
  const [mappings, setMappings] = useState([]);
  const [healthData, setHealthData] = useState(null);
  const [providerFilter, setProviderFilter] = useState('');
  const [appFilter, setAppFilter] = useState('');
  const [baselineRunId, setBaselineRunId] = useState('');

  const [runSummary, setRunSummary] = useState(null);
  const [runMetrics, setRunMetrics] = useState(null);
  const [runTraces, setRunTraces] = useState(null);
  const [collectionStatus, setCollectionStatus] = useState(null);
  const [loading, setLoading] = useState(false);
  const [collecting, setCollecting] = useState(false);
  const [error, setError] = useState('');

  // Cache historical run responses by key so switching sub-views never creates redundant API storms
  const cacheRef = useRef(new Map());

  const filteredRuns = appFilter
    ? runs.filter((r) => (r.appId || r.applicationId) === appFilter)
    : runs;

  const activeRunId = selectedRunId || filteredRuns[0]?.runId || '';

  const loadConfig = useCallback(async () => {
    try {
      const [pRes, mRes, hRes] = await Promise.all([
        apiClient.getObservabilityProviders(),
        apiClient.getObservabilityMappings(appFilter ? { applicationId: appFilter } : {}),
        apiClient.getObservabilityHealth(),
      ]);
      setProviders(pRes.data || []);
      setMappings(mRes.data || []);
      setHealthData(hRes.data || null);
    } catch (err) {
      setError(`Observability config unavailable: ${err.message}`);
    }
  }, [appFilter]);

  useEffect(() => {
    loadConfig();
  }, [loadConfig]);

  const loadRunObservability = useCallback(
    async ({ forceRefresh = false, traceFilters = {} } = {}) => {
      if (!activeRunId) {
        setRunSummary(null);
        setRunMetrics(null);
        setRunTraces(null);
        setCollectionStatus(null);
        return;
      }
      const cacheKey = JSON.stringify({
        runId: activeRunId,
        baselineRunId,
        providerFilter,
        traceFilters,
      });
      if (!forceRefresh && cacheRef.current.has(cacheKey)) {
        const cached = cacheRef.current.get(cacheKey);
        setRunSummary(cached.summary);
        setRunMetrics(cached.metrics);
        setRunTraces(cached.traces);
        setCollectionStatus(cached.status);
        return;
      }
      setLoading(true);
      setError('');
      try {
        const [sumRes, metRes, trRes, stRes] = await Promise.all([
          apiClient.getRunObservabilitySummary(activeRunId, {
            baselineRunId: baselineRunId || undefined,
            providerId: providerFilter || undefined,
          }),
          apiClient.getRunObservabilityMetrics(activeRunId, {
            providerId: providerFilter || undefined,
          }),
          apiClient.getRunObservabilityTraces(activeRunId, {
            providerId: providerFilter || undefined,
            ...traceFilters,
          }),
          apiClient.getRunCollectionStatus(activeRunId),
        ]);
        const payload = {
          summary: sumRes.data,
          metrics: metRes.data,
          traces: trRes.data,
          status: stRes.data,
        };
        cacheRef.current.set(cacheKey, payload);
        setRunSummary(payload.summary);
        setRunMetrics(payload.metrics);
        setRunTraces(payload.traces);
        setCollectionStatus(payload.status);
      } catch (err) {
        setError(err.message);
      } finally {
        setLoading(false);
      }
    },
    [activeRunId, baselineRunId, providerFilter]
  );

  // Fetch historical snapshot strictly when selection changes — NEVER on a live-metrics polling loop
  useEffect(() => {
    loadRunObservability();
  }, [loadRunObservability]);

  async function handleManualCollect() {
    if (!activeRunId || !adminToken) {
      setError('Unlock admin controls to trigger manual telemetry collection.');
      return;
    }
    setCollecting(true);
    setError('');
    try {
      await apiClient.collectRunObservability(
        activeRunId,
        { providerId: providerFilter ? Number(providerFilter) : undefined },
        adminToken
      );
      cacheRef.current.clear();
      await loadRunObservability({ forceRefresh: true });
      await loadConfig();
    } catch (err) {
      setError(err.message);
    } finally {
      setCollecting(false);
    }
  }

  const exec = runSummary?.executive || {};

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* Unified Observability Filter & Navigation Bar */}
      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Enterprise Observability &amp; APM Intelligence (P5)</h2>
            <p className="card-subtitle">
              Historical run-scoped telemetry correlation across JMeter, APM, Infrastructure, Target Application DB &amp; Node.js Runtime.
            </p>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            {[
              { id: 'correlated', label: 'Correlated Timeline' },
              { id: 'domains', label: 'APM / Infra / DB / Runtime' },
              { id: 'traces', label: 'Distributed Traces' },
              { id: 'config', label: 'Providers & Mappings' },
              { id: 'health', label: 'Collection Health' },
            ].map((t) => (
              <button
                key={t.id}
                type="button"
                className={`btn btn-sm ${subView === t.id ? 'btn-primary' : ''}`}
                onClick={() => setSubView(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        {error && <div className="banner-error">{error}</div>}

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '10px', marginBottom: '14px' }}>
          <label className="form-field">
            <span>Filter Application</span>
            <select className="input" value={appFilter} onChange={(e) => setAppFilter(e.target.value)}>
              <option value="">All Applications</option>
              {apps.map((a) => (
                <option key={a.id} value={a.id}>{a.name} ({a.id})</option>
              ))}
            </select>
          </label>
          <label className="form-field">
            <span>Selected Run (Historical Snapshot)</span>
            <select
              className="input"
              value={activeRunId}
              onChange={(e) => onSelectRun?.(e.target.value)}
            >
              {filteredRuns.length === 0 ? (
                <option value="">No runs available</option>
              ) : (
                filteredRuns.map((r) => (
                  <option key={r.runId} value={r.runId}>
                    {r.runId} ({r.status})
                  </option>
                ))
              )}
            </select>
          </label>
          <label className="form-field">
            <span>Compare Baseline Run</span>
            <select className="input" value={baselineRunId} onChange={(e) => setBaselineRunId(e.target.value)}>
              <option value="">None</option>
              {filteredRuns
                .filter((r) => r.runId !== activeRunId)
                .map((r) => (
                  <option key={r.runId} value={r.runId}>{r.runId}</option>
                ))}
            </select>
          </label>
          <label className="form-field">
            <span>Filter Provider</span>
            <select className="input" value={providerFilter} onChange={(e) => setProviderFilter(e.target.value)}>
              <option value="">Latest Available Provider</option>
              {providers.map((p) => (
                <option key={p.id} value={p.id}>{p.providerKey} ({p.site})</option>
              ))}
            </select>
          </label>
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: '8px' }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={collecting || !activeRunId}
              onClick={handleManualCollect}
            >
              {collecting ? 'Collecting…' : 'Collect Telemetry'}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={loading || !activeRunId}
              onClick={() => loadRunObservability({ forceRefresh: true })}
            >
              {loading ? 'Loading…' : 'Reload Snapshot'}
            </button>
          </div>
        </div>

        {/* Executive Overview Strip */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: '10px' }}>
          <div className="live-stat">
            <div className="live-stat-label">Run / Workload</div>
            <div className="live-stat-val" style={{ fontSize: '13px' }}>
              {exec.workload || '—'} ({exec.durationSec ?? '—'}s)
            </div>
          </div>
          <div className="live-stat">
            <div className="live-stat-label">Total Requests</div>
            <div className="live-stat-val">
              {exec.totalRequests !== null && exec.totalRequests !== undefined
                ? Number(exec.totalRequests).toLocaleString()
                : 'Unavailable'}
            </div>
          </div>
          <div className="live-stat">
            <div className="live-stat-label">Achieved Throughput</div>
            <div className="live-stat-val">{fmtExec(exec.achievedThroughputRps, ' rps')}</div>
          </div>
          <div className="live-stat">
            <div className="live-stat-label">JMeter p95 / Errors</div>
            <div className="live-stat-val" style={{ fontSize: '14px' }}>
              {fmtExec(exec.jmeterP95Ms, 'ms')} / {fmtExec(exec.errorRatePct, '%')}
            </div>
          </div>
          <div className="live-stat">
            <div className="live-stat-label">App CPU / Memory</div>
            <div className="live-stat-val" style={{ fontSize: '14px' }}>
              {fmtExec(exec.appCpuUtilizationPct, '%')} / {fmtExec(exec.appMemoryUtilizationPct, '%')}
            </div>
          </div>
          <div className="live-stat">
            <div className="live-stat-label">Target DB Pool</div>
            <div className="live-stat-val">{fmtExec(exec.dbPoolUtilizationPct, '%')}</div>
          </div>
          <div className="live-stat">
            <div className="live-stat-label">Telemetry Coverage</div>
            <div className="live-stat-val">{exec.telemetryCoveragePct ?? 0}%</div>
          </div>
        </div>
      </section>

      {subView === 'correlated' && (
        <RunCorrelationPanel
          timeline={runMetrics?.timeline}
          correlation={runSummary?.correlation}
          executionWindows={runSummary?.executionWindows}
          bottleneckIndicators={runSummary?.bottleneckIndicators || []}
          comparison={runSummary?.comparison}
        />
      )}

      {subView === 'domains' && (
        <>
          <ApplicationMetricsPanel
            metricSummaries={runSummary?.metricSummaries || {}}
            domainSeries={runMetrics?.domainSeries?.apm || []}
          />
          <InfrastructureMetricsPanel
            metricSummaries={runSummary?.metricSummaries || {}}
            coverage={runSummary?.coverage || {}}
          />
          <DatabaseMetricsPanel
            metricSummaries={runSummary?.metricSummaries || {}}
            coverage={runSummary?.coverage || {}}
          />
          <RuntimeMetricsPanel
            metricSummaries={runSummary?.metricSummaries || {}}
            coverage={runSummary?.coverage || {}}
          />
        </>
      )}

      {subView === 'traces' && (
        <DistributedTracesPanel
          tracesData={runTraces}
          onFilterChange={(filters) => loadRunObservability({ forceRefresh: true, traceFilters: filters })}
        />
      )}

      {subView === 'config' && (
        <>
          <ProviderManagementPanel
            providers={providers}
            adminToken={adminToken}
            onChanged={loadConfig}
          />
          <ApplicationMappingPanel
            apps={apps}
            providers={providers}
            mappings={mappings}
            adminToken={adminToken}
            onChanged={loadConfig}
          />
        </>
      )}

      {subView === 'health' && (
        <TelemetryHealthPanel healthData={healthData} collectionStatus={collectionStatus} />
      )}
    </div>
  );
}
