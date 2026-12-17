/**
 * PEDP Frontend REST Client
 *
 * Uses relative paths by default so both Vite dev proxy and Docker Nginx
 * reverse proxy route `/api/*` and `/health` cleanly with zero CORS issues.
 */

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '');

async function requestJson(url, options = {}) {
  const response = await fetch(`${API_BASE}${url}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(options.headers || {}),
    },
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const msg = payload.message || payload.error || `Request failed (${response.status})`;
    const err = new Error(msg);
    err.status = response.status;
    err.details = payload.details;
    throw err;
  }
  return payload;
}

export const apiClient = {
  getHealth: () => requestJson('/health'),
  getMetrics: () => requestJson('/api/metrics'),
  getScenarios: () => requestJson('/api/tests/scenarios'),
  getRuns: () => requestJson('/api/tests/runs'),
  getRunDetail: (runId) => requestJson(`/api/tests/runs/${encodeURIComponent(runId)}`),
  analyzeRun: (runId, thresholds = {}) => {
    const params = new URLSearchParams();
    Object.entries(thresholds).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
    });
    const qs = params.toString() ? `?${params.toString()}` : '';
    return requestJson(`/api/tests/runs/${encodeURIComponent(runId)}/analysis${qs}`);
  },
  compareRuns: (baseline, candidate) =>
    requestJson(
      `/api/tests/compare?baseline=${encodeURIComponent(baseline)}&candidate=${encodeURIComponent(candidate)}`
    ),
  startRun: (body, adminToken) =>
    requestJson('/api/tests/runs', {
      method: 'POST',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
      body: JSON.stringify(body),
    }),
  stopRun: (runId, adminToken) =>
    requestJson(`/api/tests/runs/${encodeURIComponent(runId)}/stop`, {
      method: 'POST',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
    }),
  getAuditLog: (adminToken) =>
    requestJson('/api/tests/audit', {
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
    }),
  getBottlenecks: () => requestJson('/api/admin/bottlenecks'),
  updateBottlenecks: (body, adminToken) =>
    requestJson('/api/admin/bottlenecks', {
      method: 'PUT',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
      body: JSON.stringify(body),
    }),
  resetBottlenecks: (adminToken) =>
    requestJson('/api/admin/bottlenecks/reset', {
      method: 'POST',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
    }),
  getOptimizations: () => requestJson('/api/admin/optimizations'),
  toggleIndexes: (enabled, adminToken) =>
    requestJson('/api/admin/optimizations/indexes', {
      method: 'POST',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
      body: JSON.stringify({ enabled }),
    }),
  toggleCache: (enabled, ttlSeconds, adminToken) =>
    requestJson('/api/admin/optimizations/cache', {
      method: 'POST',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
      body: JSON.stringify({ enabled, ttlSeconds }),
    }),
  getApps: () => requestJson('/api/apps'),
  createApp: (body, adminToken) =>
    requestJson('/api/apps', {
      method: 'POST',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
      body: JSON.stringify(body),
    }),
  updateApp: (appId, body, adminToken) =>
    requestJson(`/api/apps/${encodeURIComponent(appId)}`, {
      method: 'PUT',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
      body: JSON.stringify(body),
    }),
  deleteApp: (appId, adminToken) =>
    requestJson(`/api/apps/${encodeURIComponent(appId)}`, {
      method: 'DELETE',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
    }),
  testAppConnection: (appId, adminToken) =>
    requestJson(`/api/apps/${encodeURIComponent(appId)}/test-connection`, {
      method: 'POST',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
    }),
  getWorkloads: (params = {}) => {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v)).toString();
    return requestJson(`/api/workloads${qs ? `?${qs}` : ''}`);
  },
  createWorkload: (body, adminToken) =>
    requestJson('/api/workloads', {
      method: 'POST',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
      body: JSON.stringify(body),
    }),
  createWorkloadVersion: (workloadId, body, adminToken) =>
    requestJson(`/api/workloads/${encodeURIComponent(workloadId)}/versions`, {
      method: 'POST',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
      body: JSON.stringify(body),
    }),
  validateWorkload: (body) =>
    requestJson('/api/workloads/validate', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  previewExecution: (body) =>
    requestJson('/api/workloads/preview', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getJourneys: (params = {}) => {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v)).toString();
    return requestJson(`/api/journeys${qs ? `?${qs}` : ''}`);
  },
  createJourney: (body, adminToken) =>
    requestJson('/api/journeys', {
      method: 'POST',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
      body: JSON.stringify(body),
    }),
  createJourneyVersion: (journeyId, body, adminToken) =>
    requestJson(`/api/journeys/${encodeURIComponent(journeyId)}/versions`, {
      method: 'POST',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
      body: JSON.stringify(body),
    }),
  validateJourney: (body) =>
    requestJson('/api/journeys/validate', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getDatasets: (params = {}) => {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v)).toString();
    return requestJson(`/api/datasets${qs ? `?${qs}` : ''}`);
  },
  uploadDataset: (body, adminToken) =>
    requestJson('/api/datasets', {
      method: 'POST',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
      body: JSON.stringify(body),
    }),
  validateDataset: (datasetId, body, adminToken) =>
    requestJson(`/api/datasets/${encodeURIComponent(datasetId)}/validate`, {
      method: 'POST',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
      body: JSON.stringify(body || {}),
    }),
  deleteDataset: (datasetId, adminToken) =>
    requestJson(`/api/datasets/${encodeURIComponent(datasetId)}`, {
      method: 'DELETE',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
    }),

  // --- P5 Enterprise Observability APIs ---
  getObservabilityCapabilities: () => requestJson('/api/observability/capabilities'),
  getObservabilityHealth: () => requestJson('/api/observability/health'),
  getObservabilityProviders: (params = {}) => {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
    return requestJson(`/api/observability/providers${qs ? `?${qs}` : ''}`);
  },
  createObservabilityProvider: (body, adminToken) =>
    requestJson('/api/observability/providers', {
      method: 'POST',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
      body: JSON.stringify(body),
    }),
  updateObservabilityProvider: (id, body, adminToken) =>
    requestJson(`/api/observability/providers/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
      body: JSON.stringify(body),
    }),
  deleteObservabilityProvider: (id, adminToken) =>
    requestJson(`/api/observability/providers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
    }),
  checkObservabilityProviderHealth: (id, adminToken) =>
    requestJson(`/api/observability/providers/${encodeURIComponent(id)}/health`, {
      method: 'POST',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
    }),
  getObservabilityMappings: (params = {}) => {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
    return requestJson(`/api/observability/mappings${qs ? `?${qs}` : ''}`);
  },
  createObservabilityMapping: (body, adminToken) =>
    requestJson('/api/observability/mappings', {
      method: 'POST',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
      body: JSON.stringify(body),
    }),
  updateObservabilityMapping: (id, body, adminToken) =>
    requestJson(`/api/observability/mappings/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
      body: JSON.stringify(body),
    }),
  deleteObservabilityMapping: (id, adminToken) =>
    requestJson(`/api/observability/mappings/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
    }),
  getRunObservabilityMetrics: (runId, params = {}) => {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
    return requestJson(`/api/observability/runs/${encodeURIComponent(runId)}/metrics${qs ? `?${qs}` : ''}`);
  },
  getRunObservabilitySummary: (runId, params = {}) => {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
    return requestJson(`/api/observability/runs/${encodeURIComponent(runId)}/summary${qs ? `?${qs}` : ''}`);
  },
  getRunObservabilityTraces: (runId, params = {}) => {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
    return requestJson(`/api/observability/runs/${encodeURIComponent(runId)}/traces${qs ? `?${qs}` : ''}`);
  },
  getRunCollectionStatus: (runId) =>
    requestJson(`/api/observability/runs/${encodeURIComponent(runId)}/collection-status`),
  collectRunObservability: (runId, body, adminToken) =>
    requestJson(`/api/observability/runs/${encodeURIComponent(runId)}/collect`, {
      method: 'POST',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
      body: JSON.stringify(body || {}),
    }),
  getApplicationObservabilitySummary: (appId, params = {}) => {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
    return requestJson(`/api/observability/applications/${encodeURIComponent(appId)}/summary${qs ? `?${qs}` : ''}`);
  },
  // P6 — Performance Intelligence APIs
  getIntelligenceCapabilities: () => requestJson('/api/intelligence/capabilities'),
  getRunIntelligence: (runId, params = {}) => {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
    return requestJson(`/api/intelligence/runs/${encodeURIComponent(runId)}${qs ? `?${qs}` : ''}`);
  },
  triggerRunIntelligenceAnalysis: (runId, body, adminToken) =>
    requestJson(`/api/intelligence/runs/${encodeURIComponent(runId)}/analyze`, {
      method: 'POST',
      headers: adminToken ? { 'X-PEDP-Admin-Token': adminToken } : {},
      body: JSON.stringify(body || {}),
    }),
  getRunIntelligenceFindings: (runId, params = {}) => {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
    return requestJson(`/api/intelligence/runs/${encodeURIComponent(runId)}/findings${qs ? `?${qs}` : ''}`);
  },
  getRunIntelligenceHypotheses: (runId) =>
    requestJson(`/api/intelligence/runs/${encodeURIComponent(runId)}/hypotheses`),
  getRunIntelligenceRecommendations: (runId) =>
    requestJson(`/api/intelligence/runs/${encodeURIComponent(runId)}/recommendations`),
  getRunIntelligenceScore: (runId) =>
    requestJson(`/api/intelligence/runs/${encodeURIComponent(runId)}/score`),
  getRunIntelligenceBaselineComparison: (runId) =>
    requestJson(`/api/intelligence/runs/${encodeURIComponent(runId)}/baseline-comparison`),
  getApplicationIntelligenceTrends: (appId, params = {}) => {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
    return requestJson(`/api/intelligence/applications/${encodeURIComponent(appId)}/trends${qs ? `?${qs}` : ''}`);
  },
  getApplicationIntelligenceRegressions: (appId, params = {}) => {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
    return requestJson(`/api/intelligence/applications/${encodeURIComponent(appId)}/regressions${qs ? `?${qs}` : ''}`);
  },
};

export function buildIntelligenceReportUrl(analysisUid, format = 'html') {
  if (!analysisUid) return null;
  return `${API_BASE}/api/intelligence/analysis/${encodeURIComponent(analysisUid)}/report?format=${encodeURIComponent(format)}`;
}

export function resolveReportUrl(relativeUrl) {
  if (!relativeUrl) return null;
  return `${API_BASE}${relativeUrl}`;
}

export function buildExecutiveReportUrl(runId, { format = 'html', baseline = null, download = false } = {}) {
  if (!runId) return null;
  const params = new URLSearchParams({ format });
  if (baseline && baseline !== runId) params.set('baseline', baseline);
  if (download) params.set('download', '1');
  return `${API_BASE}/api/tests/runs/${encodeURIComponent(runId)}/report?${params.toString()}`;
}
