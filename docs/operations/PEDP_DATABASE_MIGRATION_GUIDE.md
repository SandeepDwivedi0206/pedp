# PEDP — Database Migration & Upgrade Guide (P3)

**Repository:** `SandeepDwivedi0206/pedp`  
**Migration Runner:** `backend/src/db/migrate.js`  
**Versioned SQL Directory:** `database/migrations/`

---

## 1. Migration Sequence

Migrations are executed in strict lexicographical version order and tracked with SHA-256 checksums in `perf_schema_migrations`:

| Version | File | Description | Impact on Billing Tables (`claims`, `payments`) |
|---------|------|-------------|-------------------------------------------------|
| `001` | `001_perf_schema_core.sql` | Creates `perf_applications`, `perf_environments`, `perf_application_credentials` (with `chk_perf_creds_no_plaintext`), `perf_runs`, `perf_execution_queue`, `perf_audit_events` (with append-only trigger), `perf_sla_profiles`, and `perf_baselines`. | **None (zero changes)** |
| `002` | `002_perf_indexes_and_constraints.sql` | Creates FIFO queue, active lease, run status, app/env lookup, audit entity, SLA lookup, and active baseline uniqueness indexes. | **None (zero changes)** |
| `003` | `003_perf_seed_builtin_sample_app.sql` | Idempotently seeds built-in `sample-billing` application and `sample-billing-default` environment (`ON CONFLICT DO NOTHING`). | **None (zero changes)** |

---

## 2. Transactional Safety, Locking, and Rollback Strategy

1. **Advisory Lock:** `migrate.js` acquires `pg_advisory_lock(73910421)` so concurrent container starts never race DDL execution.
2. **Per-Migration Transaction:** Each `.sql` file runs inside `BEGIN ... COMMIT`. If any statement fails, PostgreSQL executes `ROLLBACK` automatically, leaving zero partial DDL and omitting the failed version from `perf_schema_migrations`.
3. **Checksum Drift Protection:** Every applied migration stores its SHA-256 hash. Modifying a previously applied migration raises a checksum mismatch error on startup — new changes must always be added as a new numbered migration (`004_*.sql`).
4. **Post-Migration Validation:** `validateSchema()` verifies every required `perf_*` table and index exists in `pg_tables` and `pg_indexes` before startup proceeds.
5. **Rollback Procedure (Manual Emergency):** Because `perf_*` tables are fully isolated from Billing tables, rolling back a brand-new P3 deployment before production data exists can be done without touching `claims` or `payments` by restoring a pre-upgrade `pg_dump` backup taken prior to running `npm --prefix backend run migrate`.

---

## 3. Upgrading an Existing PEDP (P1 / P2 / P2.1) Installation

### Step 1: Back Up Existing PostgreSQL & Configuration
```bash
pg_dump -h $POSTGRES_HOST -U $POSTGRES_USER -d $POSTGRES_DB -Fc -f pedp_pre_p3_$(date +%Y%m%d).dump
cp reports/app-targets.json reports/app-targets.json.manual-backup 2>/dev/null || true
```

### Step 2: Run Versioned SQL Migrations
Migrations run automatically on backend startup when `PEDP_AUTO_MIGRATE_ON_STARTUP=true` (default), or can be run explicitly ahead of rollout:
```bash
npm --prefix backend run migrate
```

### Step 3: Verify Schema & Migration Status
```bash
curl -H "X-PEDP-Admin-Token: $ADMIN_API_TOKEN" \
  "http://localhost:3001/api/platform/migrations"
```

### Step 4: Safe `reports/app-targets.json` Configuration Import
On startup, `migrateLegacyAppTargetsToPostgres()` (`backend/src/persistence/configMigration.js`) automatically and idempotently imports existing custom applications from `reports/app-targets.json`:
- Preserves original application IDs and encrypted AES-256-GCM envelopes **without decrypting secrets**.
- Re-validates every target URL under P1 `validateTargetUrl()` (unauthorized URLs are rejected and reported cleanly).
- Detects and skips duplicates on subsequent restarts (100% idempotent).
- Creates a timestamped `0o600` backup (`reports/app-targets.json.backup-<timestamp>`).
- **Never deletes** the original `reports/app-targets.json` file automatically. Operators may archive or remove the legacy JSON file manually once PostgreSQL verification is complete.

---

## 4. Docker Compose Notes

`docker-compose.yml` mounts `./database/migrations:/app/database/migrations:ro` into `pedp-backend` and sets `PEDP_MIGRATIONS_DIR=/app/database/migrations`. Fresh `docker compose up` initializes Billing tables via `./database/init/` (`01_schema.sql`, `02_indexes.sql`), seeds synthetic Billing rows via `db-seeder`, and applies `perf_*` migrations cleanly on `backend` startup.
