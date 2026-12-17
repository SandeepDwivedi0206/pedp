# PEDP P4.2 — Dataset Management & Parameterization Architecture

## 1. Purpose

PEDP P4.2 introduces secure, validated, checksum-verified CSV dataset management (`backend/src/workload/datasetManager.js`, `backend/src/persistence/datasetRepository.js`, `/api/datasets`) so workloads can parameterize multi-step API journeys with realistic synthetic test data without storing file blobs in PostgreSQL or exposing local filesystem paths to API clients.

---

## 2. Configurable Limits (Environment Variables)

All upload limits are enforced server-side and configurable via `.env`:

| Environment Variable | Default | Purpose |
|---|---|---|
| `PEDP_DATASET_STORAGE_DIR` | `<repo>/datasets` | Controlled artifact storage root for uploaded CSV files |
| `PEDP_MAX_DATASET_BYTES` | `5242880` (5 MB) | Maximum raw CSV upload size |
| `PEDP_MAX_DATASET_ROWS` | `50000` | Maximum data rows (excluding header) |
| `PEDP_MAX_DATASET_COLUMNS` | `64` | Maximum columns per CSV |

The Express JSON body parser applies an `8mb` limit **strictly scoped to `/api/datasets`** (`backend/src/app.js`), leaving the rest of the API at the conservative `1mb` default.

---

## 3. Upload Validation & Security Controls

Every uploaded CSV is validated **before** writing to controlled storage:

1. **Size & Non-Empty Checks:** Rejects empty payloads, payloads exceeding `PEDP_MAX_DATASET_BYTES`, header-only files (0 data rows), and files exceeding `PEDP_MAX_DATASET_ROWS` or `PEDP_MAX_DATASET_COLUMNS`.
2. **Strict Encoding Validation:** Rejects NUL bytes (`0x00`), binary content, and invalid UTF-8 byte sequences (`TextDecoder('utf-8', { fatal: true })`). Strips UTF-8 BOM cleanly if present.
3. **RFC-4180 CSV Parsing:** Supports quoted fields, embedded commas, escaped quotes (`""`), and CRLF/LF line endings; rejects malformed unclosed quotes and ragged rows whose column count does not match the header.
4. **Header Validation:** Every column header must match `^[a-zA-Z_][a-zA-Z0-9_]{0,63}$`. Duplicate column names are rejected deterministically.
5. **Formula, Macro & Script Injection Protection:** Rejects any cell starting with spreadsheet formula/macro prefixes (`=`, `+`, `-`, `@`, `\t`, `\r` — while allowing negative numbers like `-12.50`) or containing JMeter function/script injection (`${__...}`).
6. **SHA-256 Integrity Checksum:** Computes `sha256` over the canonical UTF-8 CSV buffer and persists it in `perf_datasets.checksum_sha256` and on `perf_runs.dataset_checksum_sha256` at execution time.
7. **Controlled Storage & Path Traversal Prevention:**
   - Files are stored under `<PEDP_DATASET_STORAGE_DIR>/<dataset_key>/v<version>/<sha256_prefix>.csv`.
   - `resolveControlledDatasetPath()` resolves and asserts the target path stays strictly inside `PEDP_DATASET_STORAGE_DIR` (blocks `..`, absolute paths, and symlink/prefix escapes).
   - **No local filesystem path (`storage_ref`) is ever returned to API clients.** API responses expose only `id`, `datasetId`, `version`, `columns`, `rowCount`, `fileSizeBytes`, `checksumSha256`, `allocationMode`, `exhaustionPolicy`, and lifecycle metadata.
8. **Application/Environment Scope Isolation:** Datasets are scoped to an `applicationId` (and optionally `environmentId`). Execution submission verifies the dataset belongs to the target application/environment before compilation.
9. **Sensitive Value Redaction:** Dataset row values are **never** written to PostgreSQL metadata, audit events, or execution logs.

---

## 4. Row Allocation Modes & Exhaustion Policies

| Field | Allowed Values | Default | Behavior |
|---|---|---|---|
| `allocationMode` | `sequential`, `random`, `per_vu` | `sequential` | `sequential`: shared ordered cursor across all VUs (`shareMode.all`); `random`: deterministic Fisher-Yates shuffled run-scoped copy of the CSV with `shareMode.all`; `per_vu`: each virtual user receives its own independent row cursor (`shareMode.thread`) |
| `exhaustionPolicy` | `stop_thread`, `stop_test`, `recycle` | `stop_thread` | `stop_thread`: stops the VU cleanly when data is exhausted (`recycle=false`, `stopThread=true`); `stop_test`: stops execution when data is exhausted; `recycle`: explicitly wraps around to row 1 (`recycle=true`, `stopThread=false`) |

**Deterministic Exhaustion Guarantee:** Exhausted dataset rows are **never** silently reused unless the user explicitly selects `exhaustionPolicy: "recycle"`.

---

## 5. Retention Protection & Historical Integrity

- `perf_runs.dataset_id` references `perf_datasets(id) ON DELETE RESTRICT`, preventing physical deletion of any dataset version referenced by a historical or active run.
- `DELETE /api/datasets/:id` performs a soft-archive (`is_active = FALSE`, `archived_at = NOW()`), preserving the controlled CSV file when referenced by historical runs.
- `backend/src/persistence/retentionService.js` queries active and retained `perf_runs.dataset_id` references and explicitly protects referenced dataset files from retention cleanup.
- Before every execution, `verifyControlledDatasetFile()` re-hashes the on-disk CSV file and fails fast with HTTP `400` if the file is missing or its SHA-256 no longer matches `perf_datasets.checksum_sha256`.

---

## 6. REST API Endpoints (`/api/datasets`)

All write endpoints require `X-PEDP-Admin-Token` (`requireAdminAuth`).

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/datasets` | List active dataset metadata (filterable by `applicationId`, `environmentId`, `includeArchived`) |
| `POST` | `/api/datasets` | Validate & upload a CSV dataset (creates v1 or increments version for existing `datasetId`) |
| `GET` | `/api/datasets/:id` | Fetch dataset metadata (latest or `?version=N`); never returns local file paths |
| `POST` | `/api/datasets/:id/validate` | Verify on-disk existence, SHA-256 checksum integrity, and CSV parseability |
| `DELETE` | `/api/datasets/:id` | Soft-archive dataset while protecting files referenced by historical runs |

### Supported vs. Unsupported Formats (P4.2)
- **Supported:** UTF-8 CSV (`.csv`) with header row.
- **Not yet supported in P4.2:** JSONL, Parquet, external S3/GCS/Azure Blob dataset mounts, or dynamic database-backed dataset streaming.
