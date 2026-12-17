import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiClient, buildIntelligenceReportUrl } from '../../api/client';
import PerformanceScorecard from './PerformanceScorecard';
import RegressionFindingsPanel from './RegressionFindingsPanel';
import AnomalyDetectionPanel from './AnomalyDetectionPanel';
import RootCauseAnalysisPanel from './RootCauseAnalysisPanel';
import EvidenceExplorer from './EvidenceExplorer';
import RecommendationsPanel from './RecommendationsPanel';
import BaselineComparisonPanel from './BaselineComparisonPanel';
import SLAImpactPanel from './SLAImpactPanel';
import PerformanceTrendsPanel from './PerformanceTrendsPanel';

export default function PerformanceIntelligenceDashboard({
  apps = [],
  runs = [],
  selectedRunId,
  onSelectRun,
  adminToken,
}) {
  const [subView, setSubView] = useState('overview'); // overview | rca | evidence | baseline | trends
  const [appFilter, setAppFilter] = useState('');
  const [baselineRunId, setBaselineRunId] = useState('');
  const [allowOverride, setAllowOverride] = useState(false);
  const [enableAi, setEnableAi] = useState(false);

  const [analysis, setAnalysis] = useState(null);
  const [versions, setVersions] = useState([]);
  const [trends, setTrends] = useState(null);
  const [highlightedEvidenceUid, setHighlightedEvidenceUid] = useState(null);
  const [loading, setLoading] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [error, setError] = useState('');

  // Cache historical intelligence snapshots to avoid uncontrolled polling or redundant fetches
  const cacheRef = useRef(new Map());

  const filteredRuns = appFilter
    ? runs.filter((r) => (r.appId || r.applicationId) === appFilter)
    : runs;

  const activeRunId = selectedRunId || filteredRuns[0]?.runId || '';
  const activeRunObj = filteredRuns.find((r) => r.runId === activeRunId) || runs.find((r) => r.runId === activeRunId);
  const activeAppId = appFilter || activeRunObj?.appId || apps[0]?.id || 'sample-billing';

  const loadIntelligence = useCallback(
    async ({ forceRefresh = false } = {}) => {
      if (!activeRunId) {
        setAnalysis(null);
        setVersions([]);
        return;
      }
      const cacheKey = `${activeRunId}`;
      if (!forceRefresh && cacheRef.current.has(cacheKey)) {
        const cached = cacheRef.current.get(cacheKey);
        setAnalysis(cached.analysis);
        setVersions(cached.versions);
        return;
      }
      setLoading(true);
      setError('');
      try {
        const res = await apiClient.getRunIntelligence(activeRunId);
        const payload = { analysis: res.data || null, versions: res.versions || [] };
        cacheRef.current.set(cacheKey, payload);
        setAnalysis(payload.analysis);
        setVersions(payload.versions);
      } catch (err) {
        setError(`Failed to load performance intelligence: ${err.message}`);
      } finally {
        setLoading(false);
      }
    },
    [activeRunId]
  );

  const loadTrends = useCallback(async () => {
    if (!activeAppId) return;
    try {
      const res = await apiClient.getApplicationIntelligenceTrends(activeAppId, { limit: 25 });
      setTrends(res.data || null);
    } catch {
      // Non-blocking
    }
  }, [activeAppId]);

  useEffect(() => {
    loadIntelligence();
  }, [loadIntelligence]);

  useEffect(() => {
    loadTrends();
  }, [loadTrends]);

  async function handleRunAnalysis({ forceNewVersion = false } = {}) {
    if (!activeRunId) return;
    setAnalyzing(true);
    setError('');
    try {
      const res = await apiClient.triggerRunIntelligenceAnalysis(
        activeRunId,
        {
          baselineRunId: baselineRunId || null,
          allowIncompatibleOverride: allowOverride,
          enableAi,
          forceNewVersion,
        },
        adminToken
      );
      if (res.data) {
        setAnalysis(res.data);
        cacheRef.current.delete(activeRunId);
        await loadIntelligence({ forceRefresh: true });
        await loadTrends();
      }
    } catch (err) {
      setError(`Analysis failed: ${err.message}`);
    } finally {
      setAnalyzing(false);
    }
  }

  function handleJumpToEvidence(uid) {
    setHighlightedEvidenceUid(uid);
    setSubView('evidence');
  }

  const verdictBadgeClass =
    analysis?.verdict === 'PASS'
      ? 'pill pill-success'
      : analysis?.verdict === 'FAIL'
        ? 'pill pill-danger'
        : 'pill pill-warn';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <section className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '12px' }}>
          <div>
            <h2 style={{ margin: 0 }}>Performance Intelligence &amp; Evidence-Based RCA</h2>
            <p className="muted" style={{ margin: '4px 0 0', fontSize: '13px' }}>
              Deterministic regression &amp; anomaly detection, cross-domain P5 telemetry correlation, transparent scoring, SLA impact, and optional evidence-grounded AI RCA.
            </p>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            {analysis?.analysisUid && (
              <>
                <a
                  href={buildIntelligenceReportUrl(analysis.analysisUid, 'html')}
                  target="_blank"
                  rel="noreferrer"
                  className="btn btn-sm"
                >
                  Export HTML / Print PDF
                </a>
                <a
                  href={buildIntelligenceReportUrl(analysis.analysisUid, 'json')}
                  target="_blank"
                  rel="noreferrer"
                  className="btn btn-sm"
                >
                  JSON Report
                </a>
              </>
            )}
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!activeRunId || !adminToken || analyzing}
              onClick={() => handleRunAnalysis({ forceNewVersion: Boolean(analysis) })}
              title={!adminToken ? 'Unlock Admin Token in navbar to trigger analysis' : ''}
            >
              {analyzing ? 'Analyzing…' : analysis ? 'Re-Run New Version' : 'Run Intelligence Analysis'}
            </button>
          </div>
        </div>

        {/* Selector Controls */}
        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginTop: '14px', alignItems: 'center' }}>
          <select className="input" style={{ width: '180px' }} value={appFilter} onChange={(e) => setAppFilter(e.target.value)}>
            <option value="">All Applications</option>
            {apps.map((a) => (
              <option key={a.id} value={a.id}>{a.name || a.id}</option>
            ))}
          </select>

          <select
            className="input"
            style={{ minWidth: '240px' }}
            value={activeRunId}
            onChange={(e) => onSelectRun?.(e.target.value)}
          >
            {filteredRuns.length === 0 && <option value="">No completed runs</option>}
            {filteredRuns.map((r) => (
              <option key={r.runId} value={r.runId}>
                {r.runId} ({r.scenario} · {r.status})
              </option>
            ))}
          </select>

          <select
            className="input"
            style={{ minWidth: '210px' }}
            value={baselineRunId}
            onChange={(e) => setBaselineRunId(e.target.value)}
          >
            <option value="">Auto-select Compatible Baseline</option>
            {filteredRuns
              .filter((r) => r.runId !== activeRunId && r.status === 'COMPLETED')
              .map((r) => (
                <option key={r.runId} value={r.runId}>
                  Baseline: {r.runId} ({r.scenario})
                </option>
              ))}
          </select>

          <label style={{ display: 'flex', alignItems: 'center', gap: '5px', fontSize: '12px' }}>
            <input type="checkbox" checked={allowOverride} onChange={(e) => setAllowOverride(e.target.checked)} />
            Override incompatible baseline
          </label>

          <label style={{ display: 'flex', alignItems: 'center', gap: '5px', fontSize: '12px' }}>
            <input type="checkbox" checked={enableAi} onChange={(e) => setEnableAi(e.target.checked)} />
            Enable AI advisory RCA
          </label>
        </div>

        {/* Sub-view navigation */}
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '14px' }}>
          {[
            ['overview', 'Executive Overview & Scorecard'],
            ['rca', 'Root Cause & Recommendations'],
            ['evidence', `Evidence Explorer (${analysis?.evidence?.length || 0})`],
            ['baseline', 'Baseline & SLA Impact'],
            ['trends', 'Historical Trends'],
          ].map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`btn btn-sm ${subView === id ? 'btn-primary' : ''}`}
              onClick={() => setSubView(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </section>

      {error && <div className="banner-error">{error}</div>}
      {loading && <div className="card"><p className="muted">Loading intelligence snapshot…</p></div>}

      {/* Executive Summary Strip */}
      {analysis && (
        <section className="card">
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '10px' }}>
            <div className="live-stat">
              <div className="live-stat-label">Performance Status</div>
              <div style={{ marginTop: '6px' }}><span className={verdictBadgeClass}>{analysis.verdict}</span></div>
            </div>
            <div className="live-stat">
              <div className="live-stat-label">Performance Score</div>
              <div className="live-stat-val">{analysis.overallScore ?? 'N/A'} <span style={{ fontSize: '13px' }}>({analysis.scoreGrade})</span></div>
            </div>
            <div className="live-stat">
              <div className="live-stat-label">Regressions</div>
              <div className="live-stat-val">{analysis.regressionCount}</div>
            </div>
            <div className="live-stat">
              <div className="live-stat-label">Critical Findings</div>
              <div className="live-stat-val" style={{ color: analysis.criticalFindingCount > 0 ? 'var(--danger)' : 'var(--success)' }}>
                {analysis.criticalFindingCount}
              </div>
            </div>
            <div className="live-stat">
              <div className="live-stat-label">Anomalies</div>
              <div className="live-stat-val">{analysis.anomalyCount}</div>
            </div>
            <div className="live-stat">
              <div className="live-stat-label">SLA Status</div>
              <div className="live-stat-val" style={{ fontSize: '15px' }}>{analysis.slaStatus}</div>
            </div>
            <div className="live-stat">
              <div className="live-stat-label">Analysis Version</div>
              <div className="live-stat-val" style={{ fontSize: '15px' }}>v{analysis.analysisVersion} ({versions.length} total)</div>
            </div>
          </div>
          {analysis.summary?.headline && (
            <p style={{ margin: '12px 0 0', fontSize: '13px' }}>{analysis.summary.headline}</p>
          )}
        </section>
      )}

      {!loading && !analysis && activeRunId && (
        <section className="card">
          <p className="muted">
            No performance intelligence snapshot has been computed for run <code>{activeRunId}</code> yet. Unlock Admin Token and click <strong>Run Intelligence Analysis</strong>.
          </p>
        </section>
      )}

      {analysis && subView === 'overview' && (
        <>
          <PerformanceScorecard scorecard={analysis.scorecard} />
          <RegressionFindingsPanel findings={analysis.findings || []} onSelectEvidence={handleJumpToEvidence} />
          <AnomalyDetectionPanel
            findings={analysis.findings || []}
            anomalyMetadata={analysis.summary?.anomalyMetadata}
            onSelectEvidence={handleJumpToEvidence}
          />
        </>
      )}

      {analysis && subView === 'rca' && (
        <>
          <RootCauseAnalysisPanel
            hypotheses={analysis.hypotheses || []}
            evidence={analysis.evidence || []}
            aiStatus={analysis.aiStatus}
            aiModel={analysis.aiModel}
            aiFallbackReason={analysis.aiFallbackReason}
            aiInterpretation={analysis.summary?.aiExecutiveInterpretation}
            onSelectEvidence={handleJumpToEvidence}
          />
          <RecommendationsPanel recommendations={analysis.recommendations || []} onSelectEvidence={handleJumpToEvidence} />
        </>
      )}

      {analysis && subView === 'evidence' && (
        <EvidenceExplorer evidence={analysis.evidence || []} highlightedUid={highlightedEvidenceUid} />
      )}

      {analysis && subView === 'baseline' && (
        <>
          <BaselineComparisonPanel comparison={analysis.baselineComparison} />
          <SLAImpactPanel slaImpact={analysis.slaImpact} />
        </>
      )}

      {subView === 'trends' && <PerformanceTrendsPanel trends={trends} />}
    </div>
  );
}
