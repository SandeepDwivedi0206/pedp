# PEDP — P3 Persistence Architecture

**Repository:** `SandeepDwivedi0206/pedp`  
**Branch:** `feature/pedp-durable-platform-infrastructure`  
**Phase:** P3 — PostgreSQL Persistence, Durable Execution Queue & Crash Recovery  
**Database Engine:** PostgreSQL 16 (`perf_*` isolated namespace)

---

## 1. Architectural Goals & Isolation Guardrails

P3 transitions PEDP from volatile in-memory maps and flat JSON files (`reports/app-targets.json`, in-memory audit ring buffers, and in-memory execution locks) to **PostgreSQL 16 as the single authoritative source of platform state**.

Key guardrails enforced:
- **Strict Table Isolation:** All performance platform tables use the `perf_` prefix and live cleanly alongside the synthetic Billing domain tables (`claims`, `payments`). Synthetic Billing tables are **never** altered, dropped, or coupled via foreign keys to `perf_*` tables.
- **No Plaintext Secrets in PostgreSQL:** `perf_application_credentials` enforces a database-level `CHECK` constraint (`chk_perf_creds_no_plaintext`) permitting ONLY P1 AES-256-GCM envelopes (`{ "__enc": "v1", "iv": "...", "tag": "...", "data": "..." }`) or `env:VAR_NAME` references.
- **Artifacts Stay on Disk, Metadata Lives in PostgreSQL:** Large `results.jtl` and `html-report/` files remain on the volume filesystem; `perf_runs` stores relative artifact paths, SHA/quality flags, JSONB summaries, and reproducible configuration snapshots.
- **Append-Only Governance Audit Trail:** `perf_audit_events` enforces append-only semantics via PostgreSQL trigger `trg_perf_audit_events_append_only` blocking `UPDATE` and unapproved `DELETE`.

---

## 2. Database Entity-Relationship Diagram

```mermaid
erDiagram
    perf_applications ||--o{ perf_environments : "has environments"
    perf_applications ||--o{ perf_application_credentials : "owns credentials"
    perf_environments ||--o{ perf_application_credentials : "scoped credentials"
    perf_applications ||--o{ perf_runs : "target application"
    perf_environments ||--o{ perf_runs : "target environment"
    perf_runs ||--o| perf_execution_queue : "durable queue entry"
    perf_applications ||--o{ perf_sla_profiles : "defines SLAs"
    perf_environments ||--o{ perf_sla_profiles : "environment SLAs"
    perf_applications ||--o{ perf_baselines : "has baselines"
    perf_environments ||--o{ perf_baselines : "environment baselines"
    perf_runs ||--o{ perf_baselines : "promoted from run (ON DELETE RESTRICT)"
    perf_baselines ||--o| perf_baselines : "superseded_by_id"

    perf_applications {
        varchar id PK
        varchar name
        varchar description
        boolean built_in
        boolean is_active
        timestamptz created_at
        timestamptz updated_at
        timestamptz deleted_at
    }

    perf_environments {
        varchar id PK
        varchar application_id FK
        varchar name
        text base_url
        varchar health_path
        jsonb endpoints_json
        jsonb non_sensitive_headers_json
        boolean is_active
        boolean is_default
        timestamptz deleted_at
    }

    perf_application_credentials {
        bigserial id PK
        varchar application_id FK
        varchar environment_id FK
        varchar header_name
        varchar storage_mode "aes-256-gcm | env-ref"
        jsonb encrypted_payload "CHECK __enc=v1"
        varchar secret_ref "CHECK LIKE env:%"
        varchar key_version
        boolean is_active
    }

    perf_runs {
        varchar run_id PK
        varchar application_id FK
        varchar environment_id FK
        varchar scenario
        varchar execution_engine
        varchar status "QUEUED|STARTING|RUNNING|STOPPING|COMPLETED|FAILED|CANCELLED"
        jsonb workload_config
        jsonb config_snapshot
        text requested_target
        jsonb authorized_target_meta
        integer queue_position
        varchar worker_id
        integer process_pid
        timestamptz process_started_at
        varchar process_fingerprint
        integer egress_proxy_port
        jsonb summary_json
        jsonb artifacts_json
        varchar data_quality_status
        varchar recovery_status
        timestamptz artifacts_purged_at
    }

    perf_execution_queue {
        bigserial id PK
        varchar run_id UK,FK
        varchar idempotency_key UK
        varchar status "QUEUED|CLAIMED|RUNNING|COMPLETED|FAILED|CANCELLED|EXPIRED"
        integer priority
        timestamptz enqueued_at
        timestamptz claimed_at
        varchar worker_id
        timestamptz lease_expires_at
        integer retry_count
        integer max_retries
        boolean execution_started
    }

    perf_audit_events {
        bigserial id PK
        varchar event_uid UK
        varchar actor
        varchar action
        varchar entity_type
        varchar entity_id
        varchar outcome
        varchar correlation_id
        varchar source_ip
        jsonb metadata_json
        timestamptz created_at
    }

    perf_sla_profiles {
        bigserial id PK
        varchar profile_key UK
        varchar application_id FK
        varchar environment_id FK
        varchar scenario
        numeric p95_latency_ms
        numeric p99_latency_ms
        numeric min_throughput_rps
        numeric max_error_rate_pct
        jsonb units_json
        integer version
        boolean is_active
    }

    perf_baselines {
        bigserial id PK
        varchar application_id FK
        varchar environment_id FK
        varchar scenario
        varchar run_id FK
        integer version
        boolean is_active
        jsonb metrics_json
        jsonb units_json
        varchar promoted_by
        bigint superseded_by_id FK
    }
```

---

## 3. Run State Persistence Model

Every run record stored in `perf_runs` preserves:
- **Reproducibility Snapshot:** `workload_config` (users, rampUp, duration, thinkTimeMs, weights, safetyGuard) and `config_snapshot` (endpoints, base URL, Datadog mode, canonical measurement units).
- **Network Security Provenance (P1 + P2.1):** `requested_target`, `authorized_target_meta` (`origin`, `pinnedIp`, and per-run `egressSecurity` forwarded/blocked counters), and `egress_proxy_port`.
- **Process Ownership Metadata:** `worker_id`, `process_pid`, `process_started_at`, and `process_fingerprint` (used during crash recovery to prevent OS PID reuse errors).
- **Canonical State History:** `state_history_json` maintains an ordered transition log across `QUEUED → STARTING → RUNNING → STOPPING → COMPLETED | FAILED | CANCELLED`.
- **Data Quality & Diagnostics:** `data_quality_status` (`pending`, `valid`, `partial`, `zero_requests`, `malformed`, `missing`, `corrupt`), `safety_guard_tripped`, `failure_diagnostics`, `recovery_status`, and `recovery_notes`.

---

## 4. Retention Policy & Lifecycle Management

Implemented in `backend/src/persistence/retentionService.js` and exposed via `POST /api/platform/retention/run`:

| Scope | Environment Variable | Default | Separation / Protection Rule |
|-------|----------------------|---------|------------------------------|
| Completed run DB metadata | `PEDP_RETENTION_COMPLETED_DAYS` | `90` days | Never deletes active runs or baseline-referenced runs (`ON DELETE RESTRICT`). |
| Failed/Cancelled DB metadata | `PEDP_RETENTION_FAILED_DAYS` | `30` days | Never deletes active runs. |
| Disk artifacts (`results.jtl`, `html-report/`, `jmeter.log`, `.pedp-*`) | `PEDP_RETENTION_ARTIFACTS_DAYS` | `30` days | Purged independently of DB metadata (`artifacts_purged_at` set); baseline-referenced artifacts protected unless `includeBaselineReferenced: true`. |
| Append-only audit events | `PEDP_RETENTION_AUDIT_DAYS` | `365` days | **Never silently deleted.** Requires explicit `allowAuditPurge: true` using transactional GUC `SET LOCAL pedp.allow_audit_retention_delete = 'on'`. |

Every non-dry-run cleanup records a `RETENTION_CLEANUP` event in `perf_audit_events`.

---

## 5. Platform API Endpoints Added in P3

| Method & Path | Auth | Purpose |
|---------------|------|---------|
| `POST /api/apps/:appId/environments` | Admin Token | Add environment (`qa`, `staging`, etc.) with environment-scoped encrypted credentials. |
| `GET /api/platform/queue` | Public/Read | Inspect active claims, FIFO queued runs, and lease expirations. |
| `GET /api/platform/sla-profiles` | Public/Read | List persistent SLA profiles by app/env/scenario. |
| `POST /api/platform/sla-profiles` | Admin Token | Create versioned SLA profile with explicit measurement units. |
| `GET /api/platform/baselines` | Public/Read | List active and historical versioned baselines. |
| `POST /api/platform/baselines` | Admin Token | Promote a `COMPLETED` run as baseline (returns `409` unless `allowReplace: true` when superseding). |
| `GET /api/platform/audit` | Admin Token | Query durable append-only `perf_audit_events` with entity/action filters. |
| `POST /api/platform/retention/run` | Admin Token | Execute retention cleanup (`dryRun` supported). |
| `GET /api/platform/migrations` | Admin Token | Inspect applied migration versions, checksums, and schema validation status. |

---

## 6. Known Limitations

1. **Single-Host Execution Model:** P3 enforces transactional queue safety across multiple backend instances pointing to PostgreSQL, but distributed remote JMeter load-generator worker pools remain out of scope for P3.
2. **Application-Managed Encryption Key:** Credentials use AES-256-GCM with `PEDP_SECRET_ENCRYPTION_KEY` (or `env:VAR_NAME` indirection); external KMS/Vault envelope key rotation is a future enhancement.
3. **Artifact Filesystem Locality:** `results.jtl` and `html-report/` reside on a shared volume mount (`./jmeter/results`); S3/object-storage archival is deferred beyond P3.
