/**
 * Target Application Registry Service
 *
 * Allows teams to configure explicitly authorized non-production applications
 * directly from the PEDP Dashboard UI and execute load tests against them.
 *
 * Security Guarantees (P1):
 *   - Enforces targetPolicy (deny-by-default allowlist, DNS/IP validation,
 *     controlled private-network authorization, redirect blocking).
 *   - Encrypts sensitive headers (e.g. Authorization, API keys) at rest using
 *     AES-256-GCM and supports env:VAR_NAME secret references.
 *   - Never exposes raw credentials through API responses, logs, or errors.
 *
 * Built-in 'sample-billing' target is always available and cannot be deleted.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config/env');
const { ValidationError, NotFoundError, AppError } = require('../utils/errors');
const {
  validateTargetUrl,
  authorizedFetch,
  redactSensitiveText,
} = require('../security/targetPolicy');
const { isDbPersistenceEnabled } = require('../persistence/persistenceState');
const appRepository = require('../persistence/appRepository');

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const SENSITIVE_HEADER_REGEX = /(authorization|api[-_]?key|token|secret|cookie|password|credential|x-auth)/i;
const REDACTED_PLACEHOLDER = '[REDACTED]';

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

function isSensitiveHeaderName(name) {
  return SENSITIVE_HEADER_REGEX.test(String(name || ''));
}

function deriveEncryptionKey() {
  const secret =
    process.env.PEDP_SECRET_ENCRYPTION_KEY ||
    config.security.secretEncryptionKey ||
    process.env.ADMIN_API_TOKEN ||
    config.security.adminApiToken;
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function encryptHeaderValue(plaintext) {
  const key = deriveEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    __enc: 'v1',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: encrypted.toString('base64'),
  };
}

function decryptHeaderValue(envelope) {
  if (!envelope || typeof envelope !== 'object' || envelope.__enc !== 'v1') {
    return typeof envelope === 'string' ? envelope : '';
  }
  const key = deriveEncryptionKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(envelope.data, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

function serializeHeadersForStorage(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (v === undefined || v === null || v === '') continue;
    // Already encrypted envelope
    if (typeof v === 'object' && v.__enc === 'v1') {
      out[k] = v;
      continue;
    }
    const strVal = String(v);
    // env:VAR_NAME references are not secret values and can be stored directly
    if (strVal.startsWith('env:')) {
      out[k] = strVal;
      continue;
    }
    out[k] = isSensitiveHeaderName(k) ? encryptHeaderValue(strVal) : strVal;
  }
  return out;
}

/**
 * Resolves stored headers into live HTTP header key/value pairs for outbound requests.
 * Never pass the returned object to API responses, logs, or metadata files.
 */
function resolveRuntimeHeaders(app) {
  const resolved = {};
  for (const [k, v] of Object.entries(app?.headers || {})) {
    if (v === undefined || v === null || v === '') continue;
    let plain = '';
    if (typeof v === 'object' && v.__enc === 'v1') {
      try {
        plain = decryptHeaderValue(v);
      } catch (_err) {
        continue;
      }
    } else {
      plain = String(v);
    }

    if (plain.startsWith('env:')) {
      const envVarName = plain.slice(4).trim();
      if (/^[A-Z0-9_]{1,128}$/i.test(envVarName) && process.env[envVarName]) {
        resolved[k] = process.env[envVarName];
      }
    } else if (plain) {
      resolved[k] = plain;
    }
  }
  return resolved;
}

function sanitizeHeadersMap(headersMap = {}) {
  const safeHeaders = {};
  const redactedHeaders = [];
  let hasAuthHeader = false;

  for (const [k, v] of Object.entries(headersMap || {})) {
    if (v === undefined || v === null || v === '') continue;
    if (isSensitiveHeaderName(k)) {
      safeHeaders[k] = REDACTED_PLACEHOLDER;
      redactedHeaders.push(k);
      if (k.toLowerCase() === 'authorization') {
        hasAuthHeader = true;
      }
    } else if (typeof v === 'string') {
      safeHeaders[k] = v;
    }
  }
  return { safeHeaders, redactedHeaders, hasAuthHeader };
}

/**
 * Produces a public-safe view of a target application with all sensitive headers redacted.
 */
function sanitizeAppForResponse(app) {
  if (!app) return null;
  const { safeHeaders, redactedHeaders, hasAuthHeader } = sanitizeHeadersMap(app.headers);

  const sanitizedEnvironments = Array.isArray(app.environments)
    ? app.environments.map((env) => {
        const envHeaders = sanitizeHeadersMap(env.headers);
        return {
          id: env.id,
          applicationId: env.applicationId || app.id,
          name: env.name,
          baseUrl: env.baseUrl,
          healthPath: env.healthPath || '/health',
          isActive: env.isActive !== false,
          isDefault: Boolean(env.isDefault),
          headers: envHeaders.safeHeaders,
          hasAuthHeader: envHeaders.hasAuthHeader,
          redactedHeaders: envHeaders.redactedHeaders,
          endpoints: Array.isArray(env.endpoints) ? env.endpoints : [],
          createdAt: env.createdAt,
          updatedAt: env.updatedAt,
        };
      })
    : undefined;

  return {
    id: app.id,
    name: app.name,
    description: app.description || '',
    baseUrl: app.baseUrl,
    healthPath: app.healthPath || '/health',
    builtIn: Boolean(app.builtIn),
    isActive: app.isActive !== false,
    ...(app.environmentId ? { environmentId: app.environmentId, environmentName: app.environmentName || 'default' } : {}),
    ...(sanitizedEnvironments ? { environments: sanitizedEnvironments } : {}),
    headers: safeHeaders,
    hasAuthHeader,
    redactedHeaders,
    endpoints: Array.isArray(app.endpoints) ? app.endpoints : [],
    createdAt: app.createdAt,
    updatedAt: app.updatedAt,
  };
}

function getStorePath() {
  if (process.env.PEDP_APP_TARGETS_PATH) {
    return path.resolve(process.env.PEDP_APP_TARGETS_PATH);
  }
  return path.join(config.jmeter.reportsDir, 'app-targets.json');
}

function resetCacheForTesting() {
  customAppsCache = null;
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
  const securedApps = apps.map((app) => ({
    ...app,
    headers: serializeHeadersForStorage(app.headers),
  }));
  customAppsCache = securedApps;
  try {
    const storePath = getStorePath();
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.writeFileSync(storePath, JSON.stringify(securedApps, null, 2), { encoding: 'utf8', mode: 0o600 });
  } catch (_err) {
    // Best-effort persistence (in-memory store remains consistent)
  }
}

function slugifyId(name) {
  const base =
    String(name || 'app')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'custom-app';
  const suffix = crypto.randomBytes(2).toString('hex');
  return `${base}-${suffix}`;
}

function validateAndNormalizeApp(body = {}, existingApp = null) {
  const errors = [];

  const name = String(body.name || '').trim();
  if (!name || name.length < 2 || name.length > 80) {
    errors.push('name must be between 2 and 80 characters');
  }

  const rawBaseUrl = String(body.baseUrl || '').trim().replace(/\/+$/, '');
  // Enforce target authorization & SSRF static policy (throws 403 for policy denials)
  validateTargetUrl(rawBaseUrl, { isBuiltIn: false });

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
    const strVal = String(v ?? '').trim();
    if (strVal === REDACTED_PLACEHOLDER && existingApp?.headers?.[key] !== undefined) {
      headers[key] = existingApp.headers[key];
    } else if (strVal) {
      headers[key] = strVal;
    }
  }

  // When editing an existing app, preserve existing sensitive headers unless explicitly replaced or cleared
  if (existingApp && !body.clearAuthHeader) {
    for (const [k, v] of Object.entries(existingApp.headers || {})) {
      if (isSensitiveHeaderName(k) && headers[k] === undefined) {
        headers[k] = v;
      }
    }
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

function getAppInternalById(appId) {
  if (!appId || appId === 'sample-billing') {
    return BUILTIN_SAMPLE_BILLING;
  }
  const found = loadCustomApps().find((a) => a.id === appId);
  if (!found) {
    throw new NotFoundError(`Configured application '${appId}' not found`);
  }
  return found;
}

function listApps() {
  return [BUILTIN_SAMPLE_BILLING, ...loadCustomApps()].map(sanitizeAppForResponse);
}

function getAppById(appId) {
  return sanitizeAppForResponse(getAppInternalById(appId));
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
  return sanitizeAppForResponse(app);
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
  const normalized = validateAndNormalizeApp(body, apps[idx]);
  const updated = {
    ...apps[idx],
    ...normalized,
    updatedAt: new Date().toISOString(),
  };
  const next = [...apps];
  next[idx] = updated;
  saveCustomApps(next);
  return sanitizeAppForResponse(updated);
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
  return sanitizeAppForResponse(removed);
}

async function listAppsAsync({ includeInactive = false } = {}) {
  if (isDbPersistenceEnabled()) {
    const rows = await appRepository.listApplications({ includeInactive });
    return rows.map(sanitizeAppForResponse);
  }
  return listApps();
}

async function getAppInternalByIdAsync(appId, environmentIdOrName = null) {
  const effectiveId = appId || 'sample-billing';
  if (isDbPersistenceEnabled()) {
    const resolved = await appRepository.resolveAppAndEnvironment(effectiveId, environmentIdOrName);
    if (resolved.builtIn && !resolved.baseUrl) {
      resolved.baseUrl = config.jmeter.internalTargetUrl;
    }
    return resolved;
  }
  return getAppInternalById(effectiveId);
}

async function getAppByIdAsync(appId) {
  if (isDbPersistenceEnabled()) {
    const row = await appRepository.getApplicationById(appId || 'sample-billing');
    return sanitizeAppForResponse(row);
  }
  return getAppById(appId);
}

async function createAppAsync(body) {
  if (!isDbPersistenceEnabled()) {
    return createApp(body);
  }
  const normalized = validateAndNormalizeApp(body);
  const serializedHeaders = serializeHeadersForStorage(normalized.headers);
  const created = await appRepository.createApplication({
    id: body.id && /^[a-z0-9-]{3,64}$/.test(String(body.id)) ? String(body.id) : slugifyId(normalized.name),
    name: normalized.name,
    description: normalized.description,
    builtIn: false,
    isActive: body.isActive !== false,
    environmentName: String(body.environmentName || 'default').trim().slice(0, 64) || 'default',
    baseUrl: normalized.baseUrl,
    healthPath: normalized.healthPath,
    endpoints: normalized.endpoints,
    serializedHeaders,
    workloadPolicy: body.workloadPolicy && typeof body.workloadPolicy === 'object' ? body.workloadPolicy : {},
    isSensitiveHeaderName,
  });
  return sanitizeAppForResponse(created);
}

async function updateAppAsync(appId, body) {
  if (!isDbPersistenceEnabled()) {
    return updateApp(appId, body);
  }
  if (appId === 'sample-billing') {
    throw new ValidationError('Built-in Sample Billing API cannot be modified');
  }
  const existing = await appRepository.getApplicationById(appId);
  const normalized = validateAndNormalizeApp(body, existing);
  const serializedHeaders = serializeHeadersForStorage(normalized.headers);
  const updated = await appRepository.updateApplication(appId, {
    name: normalized.name,
    description: normalized.description,
    isActive: body.isActive !== false,
    baseUrl: normalized.baseUrl,
    healthPath: normalized.healthPath,
    endpoints: normalized.endpoints,
    serializedHeaders,
    workloadPolicy: body.workloadPolicy && typeof body.workloadPolicy === 'object' ? body.workloadPolicy : undefined,
    isSensitiveHeaderName,
  });
  return sanitizeAppForResponse(updated);
}

async function createEnvironmentAsync(appId, body) {
  if (!isDbPersistenceEnabled()) {
    throw new ValidationError('Multi-environment management requires PostgreSQL persistence');
  }
  if (appId === 'sample-billing') {
    throw new ValidationError('Built-in Sample Billing API environments cannot be modified');
  }
  const existingApp = await appRepository.getApplicationById(appId);
  const envName = String(body.name || '').trim().slice(0, 64);
  if (!envName || envName.length < 2) {
    throw new ValidationError('Environment name must be between 2 and 64 characters');
  }
  const normalized = validateAndNormalizeApp({
    name: existingApp.name,
    baseUrl: body.baseUrl,
    healthPath: body.healthPath || existingApp.healthPath || '/health',
    headers: body.headers || {},
    endpoints: Array.isArray(body.endpoints) && body.endpoints.length > 0 ? body.endpoints : existingApp.endpoints,
  });
  const serializedHeaders = serializeHeadersForStorage(normalized.headers);
  const updated = await appRepository.createEnvironment(appId, {
    name: envName,
    baseUrl: normalized.baseUrl,
    healthPath: normalized.healthPath,
    endpoints: normalized.endpoints,
    serializedHeaders,
    workloadPolicy: body.workloadPolicy && typeof body.workloadPolicy === 'object' ? body.workloadPolicy : {},
    isActive: body.isActive !== false,
    isDefault: Boolean(body.isDefault),
    isSensitiveHeaderName,
  });
  return sanitizeAppForResponse(updated);
}

async function deleteAppAsync(appId) {
  if (!isDbPersistenceEnabled()) {
    return deleteApp(appId);
  }
  const removed = await appRepository.softDeleteApplication(appId);
  return sanitizeAppForResponse(removed);
}

async function testAppConnection(appId, options = {}) {
  const app = await getAppInternalByIdAsync(appId, options.environmentId || options.environment || null);
  const checkedUrl = `${app.baseUrl}${app.healthPath}`;
  const runtimeHeaders = resolveRuntimeHeaders(app);
  const start = Date.now();
  try {
    const res = await authorizedFetch(
      checkedUrl,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          ...runtimeHeaders,
        },
        timeoutMs: 5000,
      },
      {
        isBuiltIn: Boolean(app.builtIn),
        ...options,
      }
    );
    const latencyMs = Date.now() - start;
    return {
      appId: app.id,
      checkedUrl,
      reachable: res.ok,
      statusCode: res.status,
      latencyMs,
    };
  } catch (err) {
    // Re-throw security / authorization / redirect policy errors as HTTP 403/400
    if (err instanceof AppError) {
      throw err;
    }
    return {
      appId: app.id,
      checkedUrl,
      reachable: false,
      statusCode: 0,
      latencyMs: Date.now() - start,
      error:
        err.name === 'AbortError'
          ? 'Connection timed out after 5000ms'
          : redactSensitiveText(err.message),
    };
  }
}

module.exports = {
  BUILTIN_SAMPLE_BILLING,
  REDACTED_PLACEHOLDER,
  isSensitiveHeaderName,
  encryptSecret: encryptHeaderValue,
  decryptSecret: decryptHeaderValue,
  serializeHeadersForStorage,
  sanitizeAppForResponse,
  resolveRuntimeHeaders,
  resetCacheForTesting,
  getAppInternalById,
  getAppInternalByIdAsync,
  listApps,
  listAppsAsync,
  getAppById,
  getAppByIdAsync,
  createApp,
  createAppAsync,
  updateApp,
  updateAppAsync,
  createEnvironmentAsync,
  deleteApp,
  deleteAppAsync,
  testAppConnection,
};
