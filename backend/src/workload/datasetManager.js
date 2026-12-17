/**
 * PEDP Controlled Dataset Validation, Checksum & Safe Storage Manager (P4.2)
 *
 * Enforces:
 *   - Configurable upload size, row count, and column count limits
 *   - UTF-8 encoding validation (rejects binary / NUL / invalid sequences)
 *   - RFC-4180 CSV parsing, header validation, duplicate column detection, empty dataset rejection
 *   - Formula / macro / JMeter function injection rejection
 *   - Explicit allocation modes (sequential, random, per_vu) & exhaustion policies (stop_thread, stop_test, recycle)
 *   - SHA-256 integrity checksums and path-traversal-safe controlled artifact storage
 *   - Never exposes local filesystem paths to API clients
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config/env');
const { ValidationError, AppError } = require('../utils/errors');

const SAFE_COLUMN_NAME_REGEX = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/;
const SAFE_DATASET_KEY_REGEX = /^[a-zA-Z0-9_-]{3,64}$/;
const JMETER_FUNC_INJECTION_REGEX = /\$\{\s*__/;
const NUMERIC_CELL_REGEX = /^[+-]?\d+(\.\d+)?$/;

const VALID_ALLOCATION_MODES = new Set(['sequential', 'random', 'per_vu']);
const VALID_EXHAUSTION_POLICIES = new Set(['recycle', 'stop_thread', 'stop_test']);

function getDatasetLimits(env = process.env) {
  const toPositiveInt = (val, fallback) => {
    const n = Number.parseInt(val, 10);
    return Number.isInteger(n) && n > 0 ? n : fallback;
  };
  return Object.freeze({
    storageDir: path.resolve(env.PEDP_DATASET_STORAGE_DIR || config.datasets.storageDir),
    maxBytes: toPositiveInt(env.PEDP_MAX_DATASET_BYTES, config.datasets.maxBytes),
    maxRows: toPositiveInt(env.PEDP_MAX_DATASET_ROWS, config.datasets.maxRows),
    maxColumns: toPositiveInt(env.PEDP_MAX_DATASET_COLUMNS, config.datasets.maxColumns),
  });
}

function generateDatasetKey(name) {
  const slug =
    String(name || 'dataset')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'dataset';
  return `ds-${slug}-${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * Validates that a Buffer contains clean UTF-8 text without NUL bytes or decoding errors.
 */
function assertValidUtf8Buffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    throw new ValidationError('Dataset content is empty');
  }
  if (buf.includes(0x00)) {
    throw new ValidationError('Dataset file contains NUL bytes and is not valid UTF-8 CSV');
  }
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    return decoder.decode(buf);
  } catch (_) {
    throw new ValidationError('Dataset file must be valid UTF-8 encoded text');
  }
}

/**
 * Strict RFC-4180 CSV parser returning array of rows (each an array of string cells).
 */
function parseCsvStrict(csvText) {
  const clean = csvText.replace(/^\uFEFF/, ''); // strip optional UTF-8 BOM
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    const next = clean[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      if (cell.length > 0) {
        throw new ValidationError('Malformed CSV: unexpected quote inside unquoted field');
      }
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i += 1;
    } else if (ch === '\n' || ch === '\r') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (inQuotes) {
    throw new ValidationError('Malformed CSV: unterminated quoted field');
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  // Drop trailing completely empty lines
  return rows.filter((r) => !(r.length === 1 && r[0].trim() === ''));
}

function isDangerousFormulaOrScriptCell(value) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return false;
  if (JMETER_FUNC_INJECTION_REGEX.test(trimmed)) return true;
  if (trimmed.startsWith('=') || trimmed.startsWith('@')) return true;
  if ((trimmed.startsWith('+') || trimmed.startsWith('-')) && !NUMERIC_CELL_REGEX.test(trimmed)) {
    return true;
  }
  return false;
}

/**
 * Validates CSV content deterministically against platform dataset limits & security rules.
 * Returns { valid, errors, columns, rowCount, fileSizeBytes, checksumSha256, normalizedCsv }.
 */
function validateCsvDatasetContent(rawContent, { limits = getDatasetLimits() } = {}) {
  const errors = [];
  const buf = Buffer.isBuffer(rawContent)
    ? rawContent
    : Buffer.from(String(rawContent ?? ''), 'utf8');

  if (buf.length === 0) {
    return { valid: false, errors: ['Dataset content cannot be empty'], columns: [], rowCount: 0, fileSizeBytes: 0, checksumSha256: null };
  }
  if (buf.length > limits.maxBytes) {
    return {
      valid: false,
      errors: [`Dataset size (${buf.length} bytes) exceeds configured limit (${limits.maxBytes} bytes)`],
      columns: [],
      rowCount: 0,
      fileSizeBytes: buf.length,
      checksumSha256: null,
    };
  }

  let text;
  try {
    text = assertValidUtf8Buffer(buf);
  } catch (err) {
    return { valid: false, errors: [err.message], columns: [], rowCount: 0, fileSizeBytes: buf.length, checksumSha256: null };
  }

  let rows;
  try {
    rows = parseCsvStrict(text);
  } catch (err) {
    return { valid: false, errors: [err.message], columns: [], rowCount: 0, fileSizeBytes: buf.length, checksumSha256: null };
  }

  if (rows.length === 0) {
    errors.push('Dataset CSV is empty');
    return { valid: false, errors, columns: [], rowCount: 0, fileSizeBytes: buf.length, checksumSha256: null };
  }

  const header = rows[0].map((h) => h.trim());
  if (header.length === 0) {
    errors.push('CSV header row is empty');
  }
  if (header.length > limits.maxColumns) {
    errors.push(`Column count (${header.length}) exceeds configured limit (${limits.maxColumns})`);
  }

  const seenCols = new Set();
  for (let i = 0; i < header.length; i += 1) {
    const col = header[i];
    if (!col || !SAFE_COLUMN_NAME_REGEX.test(col)) {
      errors.push(`Invalid CSV header column '${col}' at index ${i} (must match ^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$)`);
    } else if (seenCols.has(col.toLowerCase())) {
      errors.push(`Duplicate CSV header column '${col}'`);
    } else {
      seenCols.add(col.toLowerCase());
    }
  }

  const dataRows = rows.slice(1);
  if (dataRows.length === 0) {
    errors.push('Dataset must contain at least one data row after the header');
  }
  if (dataRows.length > limits.maxRows) {
    errors.push(`Row count (${dataRows.length}) exceeds configured limit (${limits.maxRows})`);
  }

  for (let r = 0; r < dataRows.length; r += 1) {
    const cells = dataRows[r];
    if (cells.length !== header.length) {
      errors.push(`Row ${r + 1} has ${cells.length} column(s); expected ${header.length}`);
      if (errors.length >= 10) break;
      continue;
    }
    for (let c = 0; c < cells.length; c += 1) {
      if (isDangerousFormulaOrScriptCell(cells[c])) {
        errors.push(
          `Row ${r + 1}, column '${header[c]}': formula, macro, or JMeter function expression is prohibited`
        );
        if (errors.length >= 10) break;
      }
    }
    if (errors.length >= 10) break;
  }

  const checksumSha256 = crypto.createHash('sha256').update(buf).digest('hex');

  return {
    valid: errors.length === 0,
    errors,
    columns: header,
    rowCount: dataRows.length,
    fileSizeBytes: buf.length,
    checksumSha256,
    buffer: buf,
  };
}

function validateDatasetMetadata(raw = {}) {
  const errors = [];
  const name = String(raw.name || '').trim();
  if (!name || name.length < 2 || name.length > 120) {
    errors.push('Dataset name must be between 2 and 120 characters');
  }

  const rawKey = raw.datasetKey || raw.datasetId || null;
  if (rawKey !== null && !SAFE_DATASET_KEY_REGEX.test(String(rawKey).trim())) {
    errors.push('datasetId must be 3–64 alphanumeric, hyphen, or underscore characters');
  }

  const format = String(raw.format || 'csv').trim().toLowerCase();
  if (format !== 'csv') {
    errors.push(`Dataset format '${format}' is not supported yet; only 'csv' is supported in P4.2`);
  }

  const allocationMode = String(raw.allocationMode || 'sequential').trim().toLowerCase();
  if (!VALID_ALLOCATION_MODES.has(allocationMode)) {
    errors.push(`allocationMode '${allocationMode}' is invalid. Supported: sequential, random, per_vu`);
  }

  const exhaustionPolicy = String(raw.exhaustionPolicy || 'stop_thread').trim().toLowerCase();
  if (!VALID_EXHAUSTION_POLICIES.has(exhaustionPolicy)) {
    errors.push(`exhaustionPolicy '${exhaustionPolicy}' is invalid. Supported: stop_thread, stop_test, recycle`);
  }

  if (errors.length > 0) {
    throw new ValidationError('Invalid dataset metadata', errors);
  }

  // Map to legacy P4.1 sharing_mode & recycle_on_eof columns cleanly
  const sharingMode =
    allocationMode === 'per_vu' ? 'per_thread' : exhaustionPolicy === 'recycle' ? 'shared' : 'unique_once';
  const recycleOnEof = exhaustionPolicy === 'recycle';

  return {
    datasetKey: rawKey ? String(rawKey).trim() : generateDatasetKey(name),
    applicationId: raw.applicationId ? String(raw.applicationId).trim() : null,
    environmentId: raw.environmentId ? String(raw.environmentId).trim() : null,
    name,
    description: String(raw.description || '').trim().slice(0, 400),
    format,
    allocationMode,
    exhaustionPolicy,
    sharingMode,
    recycleOnEof,
  };
}

/**
 * Resolves a stored relative dataset filename inside the controlled storage directory
 * with strict path-traversal containment.
 */
function resolveControlledDatasetPath(relativeStorageKey, { limits = getDatasetLimits() } = {}) {
  const rel = String(relativeStorageKey || '').trim();
  if (!rel || rel.includes('..') || path.isAbsolute(rel) || /[\\/]/.test(rel)) {
    throw new AppError('Invalid dataset storage reference (path traversal blocked)', 400, 'InvalidDatasetPath');
  }
  const baseDir = path.resolve(limits.storageDir);
  const fullPath = path.resolve(baseDir, rel);
  if (!fullPath.startsWith(`${baseDir}${path.sep}`)) {
    throw new AppError('Dataset path escapes controlled artifact storage', 400, 'InvalidDatasetPath');
  }
  return fullPath;
}

function writeControlledDatasetFile(datasetKey, versionNumber, buffer, { limits = getDatasetLimits() } = {}) {
  if (!SAFE_DATASET_KEY_REGEX.test(datasetKey)) {
    throw new ValidationError('Invalid datasetKey');
  }
  const fileName = `${datasetKey}_v${versionNumber}.csv`;
  const baseDir = path.resolve(limits.storageDir);
  fs.mkdirSync(baseDir, { recursive: true });
  const targetPath = resolveControlledDatasetPath(fileName, { limits });
  fs.writeFileSync(targetPath, buffer, { mode: 0o600 });
  return { storageKey: fileName, resolvedPath: targetPath };
}

function verifyControlledDatasetFile(datasetRecord, { limits = getDatasetLimits() } = {}) {
  const fullPath = resolveControlledDatasetPath(datasetRecord.storageKey, { limits });
  if (!fs.existsSync(fullPath)) {
    return {
      valid: false,
      errors: ['Dataset file is missing from controlled artifact storage'],
      resolvedPath: fullPath,
    };
  }
  const buf = fs.readFileSync(fullPath);
  const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
  if (datasetRecord.checksumSha256 && actualSha !== datasetRecord.checksumSha256) {
    return {
      valid: false,
      errors: ['Dataset checksum mismatch: file content has been altered since upload'],
      resolvedPath: fullPath,
      actualChecksumSha256: actualSha,
    };
  }
  const parsed = validateCsvDatasetContent(buf, { limits });
  return {
    valid: parsed.valid,
    errors: parsed.errors,
    columns: parsed.columns,
    rowCount: parsed.rowCount,
    fileSizeBytes: parsed.fileSizeBytes,
    checksumSha256: actualSha,
    resolvedPath: fullPath,
  };
}

module.exports = {
  getDatasetLimits,
  generateDatasetKey,
  parseCsvStrict,
  validateCsvDatasetContent,
  validateDatasetMetadata,
  resolveControlledDatasetPath,
  writeControlledDatasetFile,
  verifyControlledDatasetFile,
  VALID_ALLOCATION_MODES,
  VALID_EXHAUSTION_POLICIES,
};
