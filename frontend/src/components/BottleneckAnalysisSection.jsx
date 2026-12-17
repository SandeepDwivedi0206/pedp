import React, { useEffect, useRef, useState } from 'react';
import { apiClient, buildExecutiveReportUrl } from '../api/client';

const VERDICT_META = {
  PASS: { cls: 'pill-ok', label: 'VERDICT: PASS' },
  WARN: { cls: 'pill-warn', label: 'VERDICT: WARN' },
  FAIL: { cls: 'pill-danger', label: 'VERDICT: FAIL' },
};

const TERMINAL_STATUSES = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);

function isTerminalRunStatus(status) {
  return TERMINAL_STATUSES.has(String(status || '').toUpperCase());
}

export default function BottleneckAnalysisSection({ selectedRun }) {
  const [thresholds, setThresholds] = useState({
    p95ResponseTimeMs: 1000,
    p99ResponseTimeMs: 2500,
    errorRatePct: 1,
    dbQueryP95Ms: 250,
    cpuWarningPct: 80,
    memoryWarningPct: 85,
  });

  const [analysis, setAnalysis] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [refreshNonce, setRefreshNonce] = useState(0);

  // Cache completed-run analysis results by (runId + status + thresholds) to avoid repeated API & LLM calls
  const analysisCacheRef = useRef(new Map());

  const runId = selectedRun?.runId || '';
  const runStatus = String(selectedRun?.status || '').toUpperCase();
  const isCompletedRun = isTerminalRunStatus(runStatus);

  useEffect(() => {
    if (!runId) {
      setAnalysis(null);
      return undefined;
    }

    const cacheKey = `${runId}|${runStatus}|${thresholds.p95ResponseTimeMs}|${thresholds.p99ResponseTimeMs}|${thresholds.errorRatePct}|${thresholds.dbQueryP95Ms}|${thresholds.cpuWarningPct}|${thresholds.memoryWarningPct}`;

    if (isCompletedRun && refreshNonce === 0 && analysisCacheRef.current.has(cacheKey)) {
      setAnalysis(analysisCacheRef.current.get(cacheKey));
      setError(null);
      return undefined;
    }

    let cancelled = false;
    const timer = setTimeout(() => {
      setLoading(true);
      apiClient
        .analyzeRun(runId, thresholds)
        .then((res) => {
          if (!cancelled) {
            if (isCompletedRun) {
              analysisCacheRef.current.set(cacheKey, res.data);
            }
            setAnalysis(res.data);
            setError(null);
          }
        })
        .catch((err) => {
          if (!cancelled) setError(err.message);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 150);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    runId,
    runStatus,
    isCompletedRun,
    refreshNonce,
    thresholds.p95ResponseTimeMs,
    thresholds.p99ResponseTimeMs,
    thresholds.errorRatePct,
    thresholds.dbQueryP95Ms,
    thresholds.cpuWarningPct,
    thresholds.memoryWarningPct,
  ]);

  const verdict = analysis?.verdict || 'PASS';
  const verdictMeta = VERDICT_META[verdict] || VERDICT_META.PASS;
  const findings = analysis?.findings || [];
  const recommendations = analysis?.recommendations || [];

  return (
    <section className="card">
      <div className="card-header">
        <div>
          <h2 className="card-title">E. Automated Bottleneck Analysis &amp; Executive Verdict</h2>
          <p className="card-subtitle">
            Powered by the PEDP Analysis Engine (<code>analysis/analyzer.js</code>). Strictly separates measured
            telemetry from explicitly labeled root-cause hypotheses.
          </p>
        </div>

        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
          {selectedRun?.runId && (
            <>
              <span className={`pill ${verdictMeta.cls}`}>{verdictMeta.label}</span>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ padding: '5px 10px', fontSize: '12px' }}
                disabled={loading}
                onClick={() => setRefreshNonce((n) => n + 1)}
              >
                {loading ? 'Analyzing…' : 'Refresh Analysis'}
              </button>
              <a
                className="btn btn-secondary"
                style={{ padding: '5px 10px', fontSize: '12px', textDecoration: 'none' }}
                href={buildExecutiveReportUrl(selectedRun.runId, { format: 'html' })}
                target="_blank"
                rel="noreferrer"
              >
                HTML Report ↗
              </a>
              <a
                className="btn btn-secondary"
                style={{ padding: '5px 10px', fontSize: '12px', textDecoration: 'none' }}
                href={buildExecutiveReportUrl(selectedRun.runId, { format: 'json', download: true })}
              >
                JSON ↓
              </a>
              <a
                className="btn btn-secondary"
                style={{ padding: '5px 10px', fontSize: '12px', textDecoration: 'none' }}
                href={buildExecutiveReportUrl(selectedRun.runId, { format: 'csv', download: true })}
              >
                CSV ↓
              </a>
            </>
          )}
        </div>
      </div>

      <div className="form-grid" style={{ marginBottom: '16px' }}>
        <div className="field">
          <label htmlFor="th-p95">P95 Threshold (ms)</label>
          <input
            id="th-p95"
            type="number"
            min={10}
            value={thresholds.p95ResponseTimeMs}
            onChange={(e) =>
              setThresholds((p) => ({ ...p, p95ResponseTimeMs: Number(e.target.value) || 0 }))
            }
          />
        </div>
        <div className="field">
          <label htmlFor="th-p99">P99 Threshold (ms)</label>
          <input
            id="th-p99"
            type="number"
            min={20}
            value={thresholds.p99ResponseTimeMs}
            onChange={(e) =>
              setThresholds((p) => ({ ...p, p99ResponseTimeMs: Number(e.target.value) || 0 }))
            }
          />
        </div>
        <div className="field">
          <label htmlFor="th-err">Error Rate Threshold (%)</label>
          <input
            id="th-err"
            type="number"
            step="0.1"
            min={0}
            value={thresholds.errorRatePct}
            onChange={(e) =>
              setThresholds((p) => ({ ...p, errorRatePct: Number(e.target.value) || 0 }))
            }
          />
        </div>
        <div className="field">
          <label htmlFor="th-db">DB P95 Warning (ms)</label>
          <input
            id="th-db"
            type="number"
            min={5}
            value={thresholds.dbQueryP95Ms}
            onChange={(e) =>
              setThresholds((p) => ({ ...p, dbQueryP95Ms: Number(e.target.value) || 0 }))
            }
          />
        </div>
        <div className="field">
          <label htmlFor="th-cpu">CPU Warning (%)</label>
          <input
            id="th-cpu"
            type="number"
            min={10}
            max={100}
            value={thresholds.cpuWarningPct}
            onChange={(e) =>
              setThresholds((p) => ({ ...p, cpuWarningPct: Number(e.target.value) || 0 }))
            }
          />
        </div>
        <div className="field">
          <label htmlFor="th-mem">Memory Warning (%)</label>
          <input
            id="th-mem"
            type="number"
            min={10}
            max={100}
            value={thresholds.memoryWarningPct}
            onChange={(e) =>
              setThresholds((p) => ({ ...p, memoryWarningPct: Number(e.target.value) || 0 }))
            }
          />
        </div>
      </div>

      {error && <div className="banner-error">{error}</div>}

      {!selectedRun?.runId ? (
        <div className="banner-info">
          Select a completed test run from Section F (Test History) to inspect its automated verdict,
          detected bottlenecks, and downloadable executive reports.
        </div>
      ) : (
        <>
          {analysis && (
            <div className="banner-info" style={{ marginBottom: '14px' }}>
              <strong>{loading ? 'Re-evaluating… ' : ''}Analysis Summary ({selectedRun.runId}):</strong>{' '}
              Verdict <strong>{verdict}</strong> · {findings.length} finding(s) evaluated against configured
              thresholds (P95 &lt;= {analysis.thresholds?.p95ResponseTimeMs} ms, P99 &lt;={' '}
              {analysis.thresholds?.p99ResponseTimeMs} ms, Error &lt;= {analysis.thresholds?.errorRatePct}%).
            </div>
          )}

          <div className="finding-list">
            {findings.length === 0 ? (
              <div className="finding-item severity-ok">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ fontSize: '14px' }}>All Configured Thresholds Within Bounds</strong>
                  <span className="pill pill-ok">PASS</span>
                </div>
                <div style={{ fontSize: '13px', color: '#e2e8f0' }}>
                  No latency, error-rate, throughput, or infrastructure threshold breaches were observed for{' '}
                  <code>{selectedRun.runId}</code>.
                </div>
                <div style={{ fontSize: '12px', color: '#94a3b8' }}>
                  Use the Controlled Bottleneck Simulation Lab above to inject database latency, CPU burn, or
                  error faults and verify automated detection.
                </div>
              </div>
            ) : (
              findings.map((f, idx) => (
                <div key={f.id || idx} className={`finding-item severity-${f.severity}`}>
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '8px',
                    }}
                  >
                    <strong style={{ fontSize: '14px' }}>{f.title}</strong>
                    <span
                      className={`pill ${
                        f.severity === 'critical'
                          ? 'pill-danger'
                          : f.severity === 'warning'
                            ? 'pill-warn'
                            : 'pill-ok'
                      }`}
                    >
                      {String(f.severity).toUpperCase()}
                    </span>
                  </div>
                  <div style={{ fontSize: '13px', color: '#e2e8f0' }}>
                    <strong>Observed:</strong> {f.observedMeasurement}
                  </div>
                  {f.hypothesis && (
                    <div style={{ fontSize: '12px', color: '#cbd5e1' }}>{f.hypothesis}</div>
                  )}
                  {f.recommendedVerification && (
                    <div style={{ fontSize: '12px', color: '#94a3b8' }}>
                      <strong>Verify via:</strong> {f.recommendedVerification}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>

          {recommendations.length > 0 && (
            <div style={{ marginTop: '16px' }}>
              <div
                style={{
                  fontSize: '12px',
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  letterSpacing: '0.05em',
                  color: '#94a3b8',
                  marginBottom: '8px',
                }}
              >
                Prioritized Optimization Recommendations
              </div>
              <div className="finding-list">
                {recommendations.map((rec, idx) => (
                  <div key={idx} className="finding-item" style={{ borderLeft: '3px solid #38bdf8' }}>
                    <div style={{ fontSize: '12.5px', color: '#e2e8f0' }}>
                      <strong>#{idx + 1}:</strong> {typeof rec === 'string' ? rec : rec.action}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
