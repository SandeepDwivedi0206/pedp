/**
 * Durable PostgreSQL Repository for Applications, Environments, and Encrypted Credentials (P3)
 *
 * Tables:
 *   - perf_applications
 *   - perf_environments
 *   - perf_application_credentials (AES-256-GCM envelopes or env:VAR_NAME refs ONLY)
 */

const crypto = require('crypto');
const db = require('../db/pool');
const { NotFoundError, ValidationError, ConflictError } = require('../utils/errors');

function makeEnvId(appId, envName) {
  const cleanEnv = String(envName || 'default')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 20) || 'env';
  if (cleanEnv === 'default') {
    return `${appId}-default`.slice(0, 64);
  }
  const suffix = crypto.randomBytes(2).toString('hex');
  return `${appId.slice(0, 36)}-${cleanEnv}-${suffix}`.slice(0, 64);
}

function hydrateAppWithEnvironments(appRow, envRows, credRowsByEnv) {
  const environments = envRows.map((env) => {
    const creds = credRowsByEnv.get(env.id) || [];
    const headers = { ...(env.non_sensitive_headers_json || {}) };
    for (const c of creds) {
      if (!c.is_active) continue;
      headers[c.header_name] =
        c.storage_mode === 'env-ref' ? c.secret_ref : c.encrypted_payload;
    }
    return {
      id: env.id,
      applicationId: env.application_id,
      name: env.name,
      baseUrl: env.base_url,
      healthPath: env.health_path || '/health',
      endpoints: Array.isArray(env.endpoints_json) ? env.endpoints_json : [],
      headers,
      workloadPolicy:
        env.workload_policy_json && typeof env.workload_policy_json === 'object'
          ? env.workload_policy_json
          : {},
      isActive: Boolean(env.is_active),
      isDefault: Boolean(env.is_default),
      createdAt: env.created_at instanceof Date ? env.created_at.toISOString() : env.created_at,
      updatedAt: env.updated_at instanceof Date ? env.updated_at.toISOString() : env.updated_at,
    };
  });

  const defaultEnv =
    environments.find((e) => e.isDefault && e.isActive) ||
    environments.find((e) => e.isDefault) ||
    environments[0] ||
    null;

  return {
    id: appRow.id,
    name: appRow.name,
    description: appRow.description || '',
    builtIn: Boolean(appRow.built_in),
    isActive: Boolean(appRow.is_active),
    defaultEnvironmentId: defaultEnv?.id || null,
    environmentId: defaultEnv?.id || null,
    environmentName: defaultEnv?.name || 'default',
    baseUrl: defaultEnv?.baseUrl || '',
    healthPath: defaultEnv?.healthPath || '/health',
    endpoints: defaultEnv?.endpoints || [],
    headers: defaultEnv?.headers || {},
    environments,
    createdAt: appRow.created_at instanceof Date ? appRow.created_at.toISOString() : appRow.created_at,
    updatedAt: appRow.updated_at instanceof Date ? appRow.updated_at.toISOString() : appRow.updated_at,
    deletedAt: appRow.deleted_at ? new Date(appRow.deleted_at).toISOString() : null,
  };
}

function splitHeadersForDb(serializedHeaders = {}, isSensitiveHeaderName) {
  const nonSensitive = {};
  const credentials = [];

  for (const [headerName, val] of Object.entries(serializedHeaders || {})) {
    if (val === undefined || val === null || val === '') continue;
    if (typeof val === 'object' && val.__enc === 'v1') {
      credentials.push({
        headerName,
        storageMode: 'aes-256-gcm',
        encryptedPayload: val,
        secretRef: null,
      });
    } else if (typeof val === 'string' && val.startsWith('env:') && isSensitiveHeaderName(headerName)) {
      credentials.push({
        headerName,
        storageMode: 'env-ref',
        encryptedPayload: null,
        secretRef: val,
      });
    } else if (isSensitiveHeaderName(headerName)) {
      // Defensive guard: never allow plaintext sensitive headers to reach SQL
      throw new ValidationError(
        `Sensitive header '${headerName}' must be encrypted (AES-256-GCM) or an env: reference before persistence`
      );
    } else {
      nonSensitive[headerName] = String(val);
    }
  }

  return { nonSensitive, credentials };
}

async function listApplications({ includeInactive = false, pool = null } = {}) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const activeClause = includeInactive ? '' : 'AND is_active = TRUE';

  const appsRes = await queryFn(
    `SELECT * FROM perf_applications
     WHERE deleted_at IS NULL ${activeClause}
     ORDER BY built_in DESC, created_at ASC`
  );
  if (appsRes.rows.length === 0) return [];

  const appIds = appsRes.rows.map((r) => r.id);
  const envsRes = await queryFn(
    `SELECT * FROM perf_environments
     WHERE application_id = ANY($1::varchar[]) AND deleted_at IS NULL
     ORDER BY is_default DESC, created_at ASC`,
    [appIds]
  );

  const envIds = envsRes.rows.map((r) => r.id);
  const credsByEnv = new Map();
  if (envIds.length > 0) {
    const credsRes = await queryFn(
      `SELECT * FROM perf_application_credentials
       WHERE environment_id = ANY($1::varchar[]) AND is_active = TRUE`,
      [envIds]
    );
    for (const c of credsRes.rows) {
      if (!credsByEnv.has(c.environment_id)) credsByEnv.set(c.environment_id, []);
      credsByEnv.get(c.environment_id).push(c);
    }
  }

  const envsByApp = new Map();
  for (const env of envsRes.rows) {
    if (!envsByApp.has(env.application_id)) envsByApp.set(env.application_id, []);
    envsByApp.get(env.application_id).push(env);
  }

  return appsRes.rows.map((appRow) =>
    hydrateAppWithEnvironments(appRow, envsByApp.get(appRow.id) || [], credsByEnv)
  );
}

async function getApplicationById(appId, { includeDeleted = false, pool = null } = {}) {
  const queryFn = pool ? pool.query.bind(pool) : db.query;
  const deletedClause = includeDeleted ? '' : 'AND deleted_at IS NULL';
  const appRes = await queryFn(
    `SELECT * FROM perf_applications WHERE id = $1 ${deletedClause}`,
    [appId]
  );
  if (appRes.rows.length === 0) {
    throw new NotFoundError(`Configured application '${appId}' not found`);
  }

  const envsRes = await queryFn(
    `SELECT * FROM perf_environments
     WHERE application_id = $1 ${deletedClause}
     ORDER BY is_default DESC, created_at ASC`,
    [appId]
  );
  const envIds = envsRes.rows.map((r) => r.id);
  const credsByEnv = new Map();
  if (envIds.length > 0) {
    const credsRes = await queryFn(
      `SELECT * FROM perf_application_credentials
       WHERE environment_id = ANY($1::varchar[]) AND is_active = TRUE`,
      [envIds]
    );
    for (const c of credsRes.rows) {
      if (!credsByEnv.has(c.environment_id)) credsByEnv.set(c.environment_id, []);
      credsByEnv.get(c.environment_id).push(c);
    }
  }

  return hydrateAppWithEnvironments(appRes.rows[0], envsRes.rows, credsByEnv);
}

async function resolveAppAndEnvironment(appId, environmentIdOrName = null, { pool = null } = {}) {
  const app = await getApplicationById(appId, { pool });
  let env = null;
  if (environmentIdOrName) {
    env = app.environments.find(
      (e) =>
        e.id === environmentIdOrName ||
        e.name.toLowerCase() === String(environmentIdOrName).toLowerCase()
    );
    if (!env) {
      throw new NotFoundError(
        `Environment '${environmentIdOrName}' not found for application '${appId}'`
      );
    }
  } else {
    env = app.environments.find((e) => e.isDefault) || app.environments[0] || null;
  }

  if (!env) {
    throw new NotFoundError(`No active environment configured for application '${appId}'`);
  }
  if (!app.isActive || !env.isActive) {
    throw new ValidationError(
      `Target application '${app.id}' / environment '${env.name}' is inactive`
    );
  }

  return {
    ...app,
    environmentId: env.id,
    environmentName: env.name,
    baseUrl: env.baseUrl,
    healthPath: env.healthPath,
    endpoints: env.endpoints,
    headers: env.headers,
    workloadPolicy: env.workloadPolicy || {},
  };
}

async function upsertEnvironmentCredentials(client, { applicationId, environmentId, credentials }) {
  await client.query(
    `DELETE FROM perf_application_credentials WHERE environment_id = $1`,
    [environmentId]
  );
  for (const cred of credentials) {
    await client.query(
      `INSERT INTO perf_application_credentials
         (application_id, environment_id, header_name, storage_mode, encrypted_payload, secret_ref, key_version, is_active)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'v1', TRUE)`,
      [
        applicationId,
        environmentId,
        cred.headerName,
        cred.storageMode,
        cred.encryptedPayload ? JSON.stringify(cred.encryptedPayload) : null,
        cred.secretRef,
      ]
    );
  }
}

async function createApplication(
  {
    id,
    name,
    description = '',
    builtIn = false,
    isActive = true,
    environmentName = 'default',
    baseUrl,
    healthPath = '/health',
    endpoints = [],
    serializedHeaders = {},
    workloadPolicy = {},
    isSensitiveHeaderName,
    createdAt = null,
    updatedAt = null,
  },
  { pool = null } = {}
) {
  const { nonSensitive, credentials } = splitHeadersForDb(serializedHeaders, isSensitiveHeaderName);
  const envId = makeEnvId(id, environmentName);
  const runTx = async (fn) => {
    if (!pool) return db.withTransaction(fn);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const res = await fn(client);
      await client.query('COMMIT');
      return res;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  };

  try {
    await runTx(async (client) => {
      await client.query(
        `INSERT INTO perf_applications (id, name, description, built_in, is_active, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, COALESCE($6::timestamptz, NOW()), COALESCE($7::timestamptz, NOW()))`,
        [id, name, description, Boolean(builtIn), Boolean(isActive), createdAt, updatedAt]
      );

      await client.query(
        `INSERT INTO perf_environments
           (id, application_id, name, base_url, health_path, endpoints_json, non_sensitive_headers_json, workload_policy_json, is_active, is_default, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9, TRUE, COALESCE($10::timestamptz, NOW()), COALESCE($11::timestamptz, NOW()))`,
        [
          envId,
          id,
          environmentName,
          baseUrl,
          healthPath,
          JSON.stringify(endpoints),
          JSON.stringify(nonSensitive),
          JSON.stringify(workloadPolicy && typeof workloadPolicy === 'object' ? workloadPolicy : {}),
          Boolean(isActive),
          createdAt,
          updatedAt,
        ]
      );

      await upsertEnvironmentCredentials(client, {
        applicationId: id,
        environmentId: envId,
        credentials,
      });
    });
  } catch (err) {
    if (err.code === '23505') {
      throw new ConflictError(`Application or environment '${id}' already exists`);
    }
    throw err;
  }

  return getApplicationById(id, { pool });
}

async function updateApplication(
  appId,
  {
    name,
    description = '',
    isActive = true,
    baseUrl,
    healthPath = '/health',
    endpoints = [],
    serializedHeaders = {},
    workloadPolicy = undefined,
    isSensitiveHeaderName,
  },
  { pool = null } = {}
) {
  const existing = await getApplicationById(appId, { pool });
  const defaultEnv =
    existing.environments.find((e) => e.isDefault) || existing.environments[0];
  if (!defaultEnv) {
    throw new NotFoundError(`Default environment for application '${appId}' not found`);
  }

  const { nonSensitive, credentials } = splitHeadersForDb(serializedHeaders, isSensitiveHeaderName);
  const runTx = async (fn) => {
    if (!pool) return db.withTransaction(fn);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const res = await fn(client);
      await client.query('COMMIT');
      return res;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  };

  await runTx(async (client) => {
    await client.query(
      `UPDATE perf_applications
       SET name = $2, description = $3, is_active = $4
       WHERE id = $1 AND deleted_at IS NULL`,
      [appId, name, description, Boolean(isActive)]
    );

    await client.query(
      `UPDATE perf_environments
       SET base_url = $2, health_path = $3, endpoints_json = $4::jsonb,
           non_sensitive_headers_json = $5::jsonb,
           workload_policy_json = COALESCE($6::jsonb, workload_policy_json),
           is_active = $7
       WHERE id = $1 AND deleted_at IS NULL`,
      [
        defaultEnv.id,
        baseUrl,
        healthPath,
        JSON.stringify(endpoints),
        JSON.stringify(nonSensitive),
        workloadPolicy && typeof workloadPolicy === 'object' ? JSON.stringify(workloadPolicy) : null,
        Boolean(isActive),
      ]
    );

    await upsertEnvironmentCredentials(client, {
      applicationId: appId,
      environmentId: defaultEnv.id,
      credentials,
    });
  });

  return getApplicationById(appId, { pool });
}

async function createEnvironment(
  appId,
  {
    name,
    baseUrl,
    healthPath = '/health',
    endpoints = [],
    serializedHeaders = {},
    workloadPolicy = {},
    isActive = true,
    isDefault = false,
    isSensitiveHeaderName,
  },
  { pool = null } = {}
) {
  await getApplicationById(appId, { pool });
  const { nonSensitive, credentials } = splitHeadersForDb(serializedHeaders, isSensitiveHeaderName);
  const envId = makeEnvId(appId, name);

  const runTx = async (fn) => {
    if (!pool) return db.withTransaction(fn);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const res = await fn(client);
      await client.query('COMMIT');
      return res;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  };

  try {
    await runTx(async (client) => {
      if (isDefault) {
        await client.query(
          `UPDATE perf_environments SET is_default = FALSE WHERE application_id = $1 AND deleted_at IS NULL`,
          [appId]
        );
      }
      await client.query(
        `INSERT INTO perf_environments
           (id, application_id, name, base_url, health_path, endpoints_json, non_sensitive_headers_json, workload_policy_json, is_active, is_default)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9, $10)`,
        [
          envId,
          appId,
          name,
          baseUrl,
          healthPath,
          JSON.stringify(endpoints),
          JSON.stringify(nonSensitive),
          JSON.stringify(workloadPolicy && typeof workloadPolicy === 'object' ? workloadPolicy : {}),
          Boolean(isActive),
          Boolean(isDefault),
        ]
      );
      await upsertEnvironmentCredentials(client, {
        applicationId: appId,
        environmentId: envId,
        credentials,
      });
    });
  } catch (err) {
    if (err.code === '23505') {
      throw new ConflictError(`Environment '${name}' already exists for application '${appId}'`);
    }
    throw err;
  }

  return getApplicationById(appId, { pool });
}

async function softDeleteApplication(appId, { pool = null } = {}) {
  const existing = await getApplicationById(appId, { pool });
  if (existing.builtIn) {
    throw new ValidationError('Built-in Sample Billing API cannot be deleted');
  }
  const runTx = async (fn) => {
    if (!pool) return db.withTransaction(fn);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const res = await fn(client);
      await client.query('COMMIT');
      return res;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  };

  await runTx(async (client) => {
    await client.query(
      `UPDATE perf_applications SET is_active = FALSE, deleted_at = NOW() WHERE id = $1`,
      [appId]
    );
    await client.query(
      `UPDATE perf_environments SET is_active = FALSE, deleted_at = NOW() WHERE application_id = $1`,
      [appId]
    );
    await client.query(
      `UPDATE perf_application_credentials SET is_active = FALSE WHERE application_id = $1`,
      [appId]
    );
  });

  return existing;
}

module.exports = {
  listApplications,
  getApplicationById,
  resolveAppAndEnvironment,
  createApplication,
  updateApplication,
  createEnvironment,
  softDeleteApplication,
};
