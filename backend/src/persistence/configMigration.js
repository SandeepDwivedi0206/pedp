/**
 * Safe, Idempotent Configuration Migration: reports/app-targets.json -> PostgreSQL (P3)
 *
 * Guarantees:
 *   - Preserves existing application IDs and encrypted AES-256-GCM envelopes WITHOUT decrypting secrets.
 *   - Validates every target URL with P1 validateTargetUrl() prior to import.
 *   - Detects duplicate applications cleanly and skips already-imported entries (idempotent).
 *   - Retains a timestamped backup of the original JSON file and NEVER deletes the source file.
 *   - Emits a structured migration summary and durable audit event.
 */

const fs = require('fs');
const path = require('path');
const config = require('../config/env');
const { validateTargetUrl, redactSensitiveText } = require('../security/targetPolicy');
const { isSensitiveHeaderName, serializeHeadersForStorage } = require('../services/appConfigService');
const appRepository = require('./appRepository');
const { recordAuditEventAsync } = require('./auditRepository');

function getDefaultLegacyConfigPath() {
  if (process.env.PEDP_APP_TARGETS_PATH) {
    return path.resolve(process.env.PEDP_APP_TARGETS_PATH);
  }
  return path.join(config.jmeter.reportsDir, 'app-targets.json');
}

function createBackupIfNeeded(sourcePath) {
  const dir = path.dirname(sourcePath);
  const base = path.basename(sourcePath);
  const existingBackups = fs
    .readdirSync(dir)
    .filter((f) => f.startsWith(`${base}.backup-`));
  if (existingBackups.length > 0) {
    return path.join(dir, existingBackups.sort()[existingBackups.length - 1]);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(dir, `${base}.backup-${stamp}`);
  fs.copyFileSync(sourcePath, backupPath);
  try {
    fs.chmodSync(backupPath, 0o600);
  } catch (_) {
    // chmod may be a no-op on Windows
  }
  return backupPath;
}

async function migrateLegacyAppTargetsToPostgres({
  sourcePath = getDefaultLegacyConfigPath(),
  pool = null,
  actor = 'system-migration',
  dryRun = false,
} = {}) {
  const summary = {
    sourcePath,
    sourceExists: false,
    backupPath: null,
    dryRun: Boolean(dryRun),
    totalFound: 0,
    imported: [],
    skippedDuplicates: [],
    rejectedUnauthorized: [],
    errors: [],
  };

  if (!sourcePath || !fs.existsSync(sourcePath)) {
    return summary;
  }

  summary.sourceExists = true;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
  } catch (err) {
    summary.errors.push(`Failed to parse legacy JSON file: ${err.message}`);
    return summary;
  }

  if (!Array.isArray(parsed)) {
    summary.errors.push('Legacy app-targets.json root must be a JSON array');
    return summary;
  }

  summary.totalFound = parsed.length;
  if (parsed.length === 0) {
    return summary;
  }

  if (!dryRun) {
    summary.backupPath = createBackupIfNeeded(sourcePath);
  }

  const existingApps = await appRepository.listApplications({ includeInactive: true, pool });
  const existingIds = new Set(existingApps.map((a) => a.id));
  const existingFingerprints = new Set(
    existingApps.map((a) => `${String(a.name).toLowerCase()}::${String(a.baseUrl).toLowerCase()}`)
  );

  for (const item of parsed) {
    const id = String(item?.id || '').trim();
    const name = String(item?.name || '').trim();
    const baseUrl = String(item?.baseUrl || '').trim().replace(/\/+$/, '');

    if (!id || !name || !baseUrl) {
      summary.errors.push(`Skipped malformed entry missing id/name/baseUrl (${id || name || 'unknown'})`);
      continue;
    }

    const fingerprint = `${name.toLowerCase()}::${baseUrl.toLowerCase()}`;
    if (existingIds.has(id) || existingFingerprints.has(fingerprint)) {
      summary.skippedDuplicates.push({ id, name, reason: 'Already present in PostgreSQL' });
      continue;
    }

    // Validate target authorization under P1 policy before importing
    try {
      validateTargetUrl(baseUrl, { isBuiltIn: Boolean(item.builtIn) });
    } catch (err) {
      summary.rejectedUnauthorized.push({
        id,
        name,
        baseUrl: redactSensitiveText(baseUrl),
        reason: redactSensitiveText(err.message),
      });
      continue;
    }

    // Preserve already-encrypted AES-256-GCM envelopes directly without decrypting;
    // encrypt any legacy plaintext sensitive headers automatically via serializeHeadersForStorage.
    const serializedHeaders = serializeHeadersForStorage(item.headers || {});

    if (dryRun) {
      summary.imported.push({ id, name, environmentName: item.environmentName || 'default', dryRun: true });
      existingIds.add(id);
      existingFingerprints.add(fingerprint);
      continue;
    }

    try {
      await appRepository.createApplication(
        {
          id,
          name,
          description: String(item.description || ''),
          builtIn: false,
          isActive: item.isActive !== false,
          environmentName: String(item.environmentName || 'default'),
          baseUrl,
          healthPath: String(item.healthPath || '/health'),
          endpoints: Array.isArray(item.endpoints) ? item.endpoints : [],
          serializedHeaders,
          isSensitiveHeaderName,
          createdAt: item.createdAt || null,
          updatedAt: item.updatedAt || null,
        },
        { pool }
      );
      summary.imported.push({ id, name, environmentName: item.environmentName || 'default' });
      existingIds.add(id);
      existingFingerprints.add(fingerprint);
    } catch (err) {
      summary.errors.push(`Failed to import '${id}': ${redactSensitiveText(err.message)}`);
    }
  }

  if (!dryRun) {
    await recordAuditEventAsync({
      action: 'CONFIG_MIGRATION_IMPORT',
      actor,
      entityType: 'app_config_migration',
      entityId: path.basename(sourcePath),
      outcome: summary.errors.length === 0 ? 'completed' : 'completed_with_errors',
      metadata: {
        totalFound: summary.totalFound,
        importedCount: summary.imported.length,
        skippedDuplicatesCount: summary.skippedDuplicates.length,
        rejectedUnauthorizedCount: summary.rejectedUnauthorized.length,
        errorCount: summary.errors.length,
        backupCreated: Boolean(summary.backupPath),
      },
      pool,
    });
  }

  return summary;
}

module.exports = {
  getDefaultLegacyConfigPath,
  migrateLegacyAppTargetsToPostgres,
};
