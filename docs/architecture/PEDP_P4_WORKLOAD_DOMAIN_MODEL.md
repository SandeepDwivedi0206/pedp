# PEDP P4.1 — Workload Engineering Domain Model

## 1. Purpose & Scope

Phase P4.1 introduces a strongly typed, engine-independent **Workload Engineering Domain Model** for the Performance Engineering Demo Platform (PEDP). It separates *what performance engineers intend to test* (applications, environments, workloads, stages, user journeys, datasets, and safety policies) from *how a specific load generator executes it* (Apache JMeter 5.6.3 today, and future engine adapters such as k6 in a subsequent phase).

**In Scope (P4.1):**
- Engine-independent domain layer under `backend/src/workload/`
- Deterministic server-side validation and centralized workload safety policies
- Immutable versioned PostgreSQL 16 schema (`004_perf_workload_domain.sql`, `005_perf_workload_indexes.sql`)
- Versioned `/api/workloads` HTTP endpoints
- Engine-independent `ExecutionContract` integrated into the single authoritative `testExecutionService.js`
- Preservation of all six predefined scenarios (`smoke`, `load`, `stress`, `spike`, `endurance`, `billing-workflow`)

**Explicitly Out of Scope (Deferred to P4.2+):**
- Frontend visual workload/journey designer
- k6 execution runtime
- Distributed load generator worker fleets
- Any modifications to synthetic Billing tables (`claims`, `payments`)

---

## 2. Domain Entities & Relationships

```
perf_applications (P3)
  └── 1:N ── perf_environments (P3 + workload_policy_json in P4.1)
                ├── 1:N ── perf_workload_definitions (immutable versioned)
                │             └── 1:N ── perf_workload_stages (immutable ordered stages)
                ├── 1:N ── perf_journeys (versioned user workflows)
                │             └── 1:N ── perf_journey_steps (ordered safe steps)
                ├── 1:N ── perf_datasets (parameterized CSV/JSON test data references)
                └── 1:N ── perf_runs (P3 + workload_definition_id ON DELETE RESTRICT,
                                          workload_key, workload_version, execution_contract_json)
```

### 2.1 `WorkloadDefinition` (`backend/src/workload/workloadDefinition.js`)

Represents an immutable, deterministic workload specification:
- **Identity & Versioning:** `workloadId` (logical key, e.g., `billing-core-load`), `versionNumber` (`1, 2, 3, ...`), `isLatest`, `definitionHash` (canonical SHA-256 of normalized parameters + stages).
- **Target Scope:** `applicationId`, `environmentId`.
- **Pattern:** `smoke | load | stress | spike | endurance | custom`.
- **Load Model:** `vu` (closed-loop virtual users) **or** `rps` (open-loop target requests per second).
- **Core Timing & Load Parameters:**
  - `virtualUsers` (positive integer when `loadModel === 'vu'`)
  - `targetRps` (positive finite number when `loadModel === 'rps'`)
  - `concurrencyLimit` (optional upper bound on concurrent threads; recommended for `rps` workloads)
  - `rampUpSeconds` (non-negative integer)
  - `durationSeconds` (positive integer; auto-derived from sequential stage sum if stages are provided)
  - `warmUpSeconds` / `coolDownSeconds` (non-negative integers; included in total bounded execution duration)
  - `pacingMs` / `thinkTimeMs` (non-negative integers)
  - `stageExecutionMode` (`'sequential'` in P4.1)
  - `executionEngine` (`'apache-jmeter-5.6.3'` in P4.1; `'k6'` is declared for contract foresight but non-executable)

### 2.2 `WorkloadStage` (`perf_workload_stages`)

Supports multi-phase sequential traffic profiles (e.g., ramp -> steady -> spike -> drain):
- `stageId` (`stage_key`): unique within a workload version (`1–64` safe characters)
- `name`: human-readable phase label
- `executionOrder`: unique positive integer defining sequential execution order
- `durationSeconds`: positive integer bounded by effective policy
- `rampUpSeconds`: non-negative integer, cannot exceed `durationSeconds`
- `targetVus` **XOR** `targetRps`: strictly matched to the parent workload's `loadModel` (enforced both in `workloadValidator.js` and PostgreSQL `CHECK` constraint `chk_perf_stage_single_target`)
- Optional `pacingMs` and `thinkTimeMs` overrides per stage

### 2.3 VU-Driven vs. RPS-Driven Execution Semantics

PEDP **never silently merges or accepts conflicting load models**:

| Dimension | VU-Driven (`loadModel: "vu"`) | RPS-Driven (`loadModel: "rps"`) |
|---|---|---|
| Queueing Model | Closed-loop (fixed concurrency; throughput depends on response time + think time) | Open-loop (target arrival rate in requests/sec; concurrency scales up to `concurrencyLimit`) |
| Required Target Field | `virtualUsers` (or per-stage `targetVus`) | `targetRps` (or per-stage `targetRps`) |
| Forbidden Field | `targetRps` / stage `targetRps` -> **400 ValidationError** | `virtualUsers` / stage `targetVus` -> **400 ValidationError** |
| Concurrency Guard | `virtualUsers <= concurrencyLimit` (if set) | `concurrencyLimit` bounds maximum worker threads (defaults to policy `maxVus` with warning if omitted) |

### 2.4 `JourneyDefinition` & `JourneyStep` (`backend/src/workload/journeyDefinition.js`)

Engine-independent business workflow steps bound to an authorized application/environment:
- Allowed `stepType` values: `http_request`, `think_time`, `assertion`.
- **No shell, script, or arbitrary code step types are allowed.**
- Every `http_request` step requires a **relative `requestPath`** starting with a single `/` (never `http://`, `https://`, or `//`) so a journey can never escape the P1 authorized target origin.
- Inline sensitive headers (`Authorization`, `X-Api-Key`, `Cookie`, tokens, secrets) are deterministically rejected; credentials remain encrypted at rest in `perf_application_credentials`.

### 2.5 `Dataset` (`perf_datasets`)

Metadata reference for parameterized CSV/JSON test data (`dataset_key`, `version_number`, `format`, `storage_path`, `sharing_mode`, `recycle_on_eof`, `row_count`, `schema_columns_json`, `checksum_sha256`).

---

## 3. Versioning & Immutability Strategy

1. **Append-Only Versions:** Updating a workload via `PUT /api/workloads/:id` or `POST /api/workloads/:id/versions` **never mutates existing rows**. Inside a PostgreSQL transaction guarded by `pg_advisory_xact_lock(hashtext(workload_key))`:
   - Previous latest version has `is_latest` flipped to `FALSE`.
   - A brand-new row is inserted with `version_number = MAX(version_number) + 1`, `is_latest = TRUE`, and its immutable child `perf_workload_stages`.
   - Partial unique index `uq_perf_workload_latest_active` guarantees at most one active latest version per `workload_key`.
2. **Database-Enforced Immutability:** PostgreSQL `BEFORE UPDATE` triggers (`trg_perf_workload_definitions_immutable` and `trg_perf_workload_stages_immutable`) reject any SQL attempt to alter specification columns (`virtual_users`, `target_rps`, `duration_seconds`, `pattern`, `load_model`, `definition_hash`, stage targets, etc.) on persisted rows. Only lifecycle flags (`is_latest`, `is_active`, `deleted_at`) may transition.
3. **Foreign-Key History Protection:** `perf_runs.workload_definition_id` references `perf_workload_definitions(id) ON DELETE RESTRICT`. Physical deletion of any workload version referenced by a run is blocked by PostgreSQL.
4. **Soft Deletion & Snapshot Integrity:** `DELETE /api/workloads/:id` soft-deletes (`is_active = FALSE, deleted_at = NOW()`). Historical runs preserve both the FK reference (`workload_definition_id`, `workload_key`, `workload_version`) and the exact sealed `execution_contract_json`, ensuring `GET /api/tests/compare` accurately reports the `workloadKey`, `workloadVersion`, and `definitionHash` for baseline vs. candidate runs.

---

## 4. API Contracts (`/api/workloads`)

All mutating and validation endpoints require `X-PEDP-Admin-Token` (or `Authorization: Bearer <admin-token>`), follow standard PEDP error envelopes, and never return credentials or secret values.

| Method & Path | Auth | Behavior |
|---|---|---|
| `GET /api/workloads` | Read | Lists latest active workloads (filterable by `applicationId`, `environmentId`, `pattern`, `loadModel`) |
| `POST /api/workloads` | Admin | Validates policy + target authorization, creates immutable `v1` workload + stages in a transaction (`201`) |
| `POST /api/workloads/validate` | Admin | Pure deterministic validation against platform policy, environment policy, and P1 target allowlist (returns `200` if valid, `400` if invalid, `403` if target unauthorized) |
| `GET /api/workloads/:id` | Read | Fetches latest version (or exact historical version via `?version=N`) |
| `PUT /api/workloads/:id` | Admin | Preserves prior version(s) and atomically creates next immutable version (`201`) |
| `GET /api/workloads/:id/versions` | Read | Lists all immutable versions for `:id` ordered newest-first |
| `POST /api/workloads/:id/versions` | Admin | Explicitly creates next immutable version for `:id` (`201`) |
| `DELETE /api/workloads/:id` | Admin | Soft-deletes active workload while preserving all historical run references (`200`) |

---

## 5. Module Layout

```
backend/src/workload/
├── workloadTypes.js        # Canonical enums, schema version, executable engine allowlist
├── workloadPolicy.js       # Server-side policy limits & environment tightening logic
├── workloadNormalizer.js   # Canonicalization without hiding VU/RPS conflicts
├── workloadValidator.js    # Deterministic structural, policy, conflict & P1 target validation
├── workloadDefinition.js   # Immutable definition factory, SHA-256 hash & predefined scenario mapper
├── journeyDefinition.js    # Safe relative-path journey & step validator
└── executionContract.js    # Engine-independent ExecutionContract builder & validator
```
