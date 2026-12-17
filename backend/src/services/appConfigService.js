/**
 * Target Application Registry Service
 *
 * Allows teams to configure external or local non-production applications
 * directly from the PEDP Dashboard UI and execute load tests against them.
 *
 * Built-in 'sample-billing' target is always available and cannot be deleted.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config/env');
const { ValidationError, NotFoundError } = require('../utils/errors');

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const BLOCKED_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
]);

const BUILTIN_SAMPLE_BILLING = {
  id: 'sample-billing',
  name: 'Sample Billing API (Built-In)',
  description: 'PEDP built-in synthetic Billing REST API (10,000 claims & 5,000 payments)',
  baseUrl: config.jmeter.internalTargetUrl,
  healthPath: '/health',
  builtIn: true,
  headers: {},
  endpoints: [
    { label: 'GET /api/claims (Paginated)', method: 'GET', path: '/api/claims?page=1&limit=20', weight: 40 },
    { label: 'POST /api/claims', method: 'POST', path: '/api/claims', weight: 15 },
    { label: 'GET /api/payments (Paginated)', method: 'GET', path: '/api/payments?page=1&limit=20', weight: 20 },
    { label: 'POST /api/payments', method: 'POST', path: '/api/payments', weight: 10 },
    { label: 'GET /api/reports/financial', method: 'GET', path: '/api/reports/financial', weight: 15 },
  ],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

let customAppsCache = null;

function getStorePath() {
  return path.join(config.jmeter.reportsDir, 'app-targets.json');
}

function loadCustomApps() {
  if (customAppsCache !== null) return customAppsCache;
  try {
    const storePath = getStorePath();
    if (fs.existsSync(storePath)) {
      const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      if (Array.isArray(parsed)) {
        customAppsCache = parsed;
        return customAppsCache;
      }
    }
  } catch (_err) {
    // Fall back to empty in-memory list if unreadable
  }
  customAppsCache = [];
  return customAppsCache;
}

function saveCustomApps(apps) {
  customAppsCache = apps;
  try {
    const storePath = getStorePath();
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.writeFileSync(storePath, JSON.stringify(apps, null, 2), 'utf8');
  } catch (_err) {
    // Best-effort persistence (in-memory store remains consistent)
  }
}

function slugifyId(name) {
  const base = String(name || 'app')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'custom-app';
  const suffix = crypto.randomBytes(2).toString('hex');
  return `${base}-${suffix}`;
}

function validateAndNormalizeApp(body = {}) {
  const errors = [];

  const name = String(body.name || '').trim();
  if (!name || name.length < 2 || name.length > 80) {
    errors.push('name must be between 2 and 80 characters');
  }

  const rawBaseUrl = String(body.baseUrl || '').trim().replace(/\/+$/, '');
  let parsedUrl = null;
  try {
    parsedUrl = new URL(rawBaseUrl);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      errors.push('baseUrl must use http:// or https:// protocol');
    }
    if (BLOCKED_HOSTS.has(parsedUrl.hostname.toLowerCase())) {
      errors.push('baseUrl hostname is not permitted');
    }
  } catch (_err) {
    errors.push('baseUrl must be a valid HTTP/HTTPS URL (e.g. http://host.docker.internal:8080)');
  }

  const healthPath = String(body.healthPath || '/health').trim();
  if (!healthPath.startsWith('/')) {
    errors.push('healthPath must start with /');
  }

  const rawHeaders = body.headers && typeof body.headers === 'object' ? body.headers : {};
  const headers = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    const key = String(k || '').trim();
    if (!key) continue;
    if (key.length > 64) {
      errors.push(`Header name '${key}' is too long`);
      continue;
    }
    headers[key] = String(v ?? '').trim();
  }

  const rawEndpoints = Array.isArray(body.endpoints) ? body.endpoints : [];
  if (rawEndpoints.length === 0) {
    errors.push('At least one endpoint is required');
  }

  const endpoints = rawEndpoints.map((ep, idx) => {
    const method = String(ep.method || 'GET').trim().toUpperCase();
    const epPath = String(ep.path || '').trim();
    const weight = Number(ep.weight ?? 10);
    const label = String(ep.label || `${method} ${epPath}`).trim();

    if (!ALLOWED_METHODS.has(method)) {
      errors.push(`Endpoint #${idx + 1}: method must be one of GET, POST, PUT, PATCH, DELETE`);
    }
    if (!epPath.startsWith('/')) {
      errors.push(`Endpoint #${idx + 1}: path must start with /`);
    }
    if (!Number.isFinite(weight) || weight < 1 || weight > 100) {
      errors.push(`Endpoint #${idx + 1}: weight must be between 1 and 100`);
    }

    let parsedBody = null;
    if (ep.body !== undefined && ep.body !== null && ep.body !== '') {
      if (typeof ep.body === 'string') {
        try {
          parsedBody = JSON.parse(ep.body);
        } catch (_err) {
          errors.push(`Endpoint #${idx + 1}: body must be valid JSON`);
        }
      } else if (typeof ep.body === 'object') {
        parsedBody = ep.body;
      }
    }

    return {
      label: label.slice(0, 80),
      method,
      path: epPath,
      weight: Math.round(weight),
      ...(parsedBody !== null ? { body: parsedBody } : {}),
    };
  });

  if (errors.length > 0) {
    throw new ValidationError('Invalid application configuration', errors);
  }

  return {
    name,
    description: String(body.description || '').trim().slice(0, 240),
    baseUrl: rawBaseUrl,
    healthPath,
    headers,
    endpoints,
  };
}

function listApps() {
  return [BUILTIN_SAMPLE_BILLING, ...loadCustomApps()];
}

function getAppById(appId) {
  if (!appId || appId === 'sample-billing') {
    return BUILTIN_SAMPLE_BILLING;
  }
  const found = loadCustomApps().find((a) => a.id === appId);
  if (!found) {
    throw new NotFoundError(`Configured application '${appId}' not found`);
  }
  return found;
}

function createApp(body) {
  const normalized = validateAndNormalizeApp(body);
  const now = new Date().toISOString();
  const app = {
    id: slugifyId(normalized.name),
    ...normalized,
    builtIn: false,
    createdAt: now,
    updatedAt: now,
  };
  const apps = [...loadCustomApps(), app];
  saveCustomApps(apps);
  return app;
}

function updateApp(appId, body) {
  if (appId === 'sample-billing') {
    throw new ValidationError('Built-in Sample Billing API cannot be modified');
  }
  const apps = loadCustomApps();
  const idx = apps.findIndex((a) => a.id === appId);
  if (idx === -1) {
    throw new NotFoundError(`Configured application '${appId}' not found`);
  }
  const normalized = validateAndNormalizeApp(body);
  const updated = {
    ...apps[idx],
    ...normalized,
    updatedAt: new Date().toISOString(),
  };
  const next = [...apps];
  next[idx] = updated;
  saveCustomApps(next);
  return updated;
}

function deleteApp(appId) {
  if (appId === 'sample-billing') {
    throw new ValidationError('Built-in Sample Billing API cannot be deleted');
  }
  const apps = loadCustomApps();
  const idx = apps.findIndex((a) => a.id === appId);
  if (idx === -1) {
    throw new NotFoundError(`Configured application '${appId}' not found`);
  }
  const [removed] = apps.splice(idx, 1);
  saveCustomApps([...apps]);
  return removed;
}

async function testAppConnection(appId) {
  const app = getAppById(appId);
  const checkedUrl = `${app.baseUrl}${app.healthPath}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  const start = Date.now();
  try {
    const res = await fetch(checkedUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...(app.headers || {}),
      },
      signal: controller.signal,
    });
    const latencyMs = Date.now() - start;
    return {
      appId: app.id,
      checkedUrl,
      reachable: res.ok,
      statusCode: res.status,
      latencyMs,
    };
  } catch (err) {
    return {
      appId: app.id,
      checkedUrl,
      reachable: false,
      statusCode: 0,
      latencyMs: Date.now() - start,
      error: err.name === 'AbortError' ? 'Connection timed out after 5000ms' : err.message,
    };
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = {
  BUILTIN_SAMPLE_BILLING,
  listApps,
  getAppById,
  createApp,
  updateApp,
  deleteApp,
  testAppConnection,
};
