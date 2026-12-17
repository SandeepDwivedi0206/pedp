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
};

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
