# PEDP — P3 Durable Execution Queue & Concurrency Architecture

**Repository:** `SandeepDwivedi0206/pedp`  
**Branch:** `feature/pedp-durable-platform-infrastructure`  
**Primary Modules:** `backend/src/persistence/runQueueRepository.js`, `backend/src/services/testExecutionService.js`

---

## 1. Execution Lifecycle

PEDP preserves a **single authoritative execution manager** (`testExecutionService.js` + `jmeterAdapter.js`) backed by PostgreSQL (`perf_runs` and `perf_execution_queue`):

1. **Submission (`POST /api/tests/runs`):** Validates scenario bounds and enforces P1 `validateTargetUrl()` against the resolved application & environment.
2. **Atomic Enqueue:** Inside a single PostgreSQL transaction, checks optional `idempotencyKey` (rejecting duplicates with `409 Conflict`), computes FIFO `queue_position`, inserts `perf_runs` (`QUEUED`), and inserts `perf_execution_queue` (`QUEUED`, `execution_started = FALSE`).
3. **Transactional FIFO Claim (`claimNextQueuedRun`):**
   - Acquires transactional advisory lock `pg_advisory_xact_lock(73910422)` to serialize concurrency-slot accounting across competing backend instances.
   - Verifies `COUNT(*) WHERE status IN ('CLAIMED', 'RUNNING') < maxConcurrentRuns`.
   - Selects the oldest eligible entry using:
     ```sql
     SELECT q.* FROM perf_execution_queue q
     JOIN perf_runs r ON r.run_id = q.run_id
     WHERE q.status = 'QUEUED' AND r.status = 'QUEUED'
     ORDER BY q.priority DESC, q.enqueued_at ASC, q.id ASC
     FOR UPDATE OF q SKIP LOCKED
     LIMIT 1
     ```
   - Atomically transitions queue row `QUEUED → CLAIMED` with `worker_id` + `lease_expires_at`, and `perf_runs` `QUEUED → STARTING`.
4. **Isolated JMeter Launch:** Starts the P2.1 Authorizing Egress Proxy (`127.0.0.1:0`), writes `0o600` ephemeral secret/run properties and `.pedp-pid-<runId>.json`, and spawns Apache JMeter with `shell: false`.
5. **Process Ownership Persistence & Lease Heartbeat:** Calls `markRunProcessStarted()` immediately upon spawn, setting `execution_started = TRUE` and recording `process_pid`, `process_started_at`, `process_fingerprint`, and `egress_proxy_port`. Renews lease every `PEDP_QUEUE_HEARTBEAT_MS` (default `15s`).
6. **Authoritative Finalization:** On completion, failure, or cancellation, atomically updates `perf_runs` and `perf_execution_queue` (`finalizeRun`), records an append-only `RUN_COMPLETED` / `RUN_FAILED` / `RUN_CANCELLED` audit event, and immediately triggers `drainQueueOnce()` to claim the next FIFO entry.

---

## 2. Queue State Diagram

```mermaid
stateDiagram-v2
    [*] --> QUEUED: enqueueRun() [atomic TX]
    QUEUED --> CANCELLED: cancelQueuedRun() [operator stop]
    QUEUED --> CLAIMED: claimNextQueuedRun() [SKIP LOCKED + concurrency check]
    CLAIMED --> RUNNING: markRunProcessStarted() [execution_started = TRUE]
    CLAIMED --> QUEUED: releaseExpiredLeases() [ONLY if execution_started=FALSE & retry_count < max_retries]
    CLAIMED --> EXPIRED: releaseExpiredLeases() [retries exhausted]
    CLAIMED --> FAILED: pre-launch error
    CLAIMED --> CANCELLED: operator stop before spawn
    RUNNING --> COMPLETED: exit 0 + valid JTL + valid HTML + no safety guard trip
    RUNNING --> FAILED: non-zero exit / safety guard / invalid JTL / incomplete HTML
    RUNNING --> CANCELLED: operator stop / graceful SIGTERM shutdown
    RUNNING --> EXPIRED: lease expired after execution_started=TRUE (NO AUTO-REPLAY)
    EXPIRED --> FAILED: startup crash recovery reconciles run
```

---

## 3. Concurrency, Leasing, and No-Replay Safety Rules

| Guarantee | Implementation |
|-----------|----------------|
| **FIFO Ordering** | `ORDER BY priority DESC, enqueued_at ASC, id ASC` (indexed by `idx_perf_queue_fifo`). Default priority is `0`, producing strict FIFO ordering. |
| **No Duplicate Claims** | `pg_advisory_xact_lock(73910422)` + `FOR UPDATE OF q SKIP LOCKED` guarantees two competing backend instances can never claim the same `run_id`. |
| **Configurable Concurrency** | Controlled via `PEDP_MAX_CONCURRENT_RUNS` (default `1`), enforced transactionally inside `claimNextQueuedRun()`. |
| **Duplicate Submission Protection** | Optional `idempotencyKey` backed by `UNIQUE` constraint on `perf_execution_queue.idempotency_key` (`409 Conflict` on duplicate). |
| **Stale Lease Detection** | Indexed by `idx_perf_queue_active_leases` (`status IN ('CLAIMED','RUNNING'), lease_expires_at`). |
| **Strict No-Auto-Replay Rule** | Once `execution_started = TRUE` (JMeter was spawned or may have sent HTTP load), expired leases transition to `EXPIRED` and are **NEVER** re-queued automatically. Only pre-launch claims (`execution_started = FALSE`) with explicit `retry_count < max_retries` may be safely returned to `QUEUED`. |

---

## 4. Operational Configuration

```bash
PEDP_MAX_CONCURRENT_RUNS=1      # Maximum concurrent JMeter runs across backend instances
PEDP_QUEUE_POLL_MS=1500         # Scheduler polling interval (ms)
PEDP_QUEUE_LEASE_MS=60000       # Worker lease duration (ms)
PEDP_QUEUE_HEARTBEAT_MS=15000   # Active run lease renewal interval (ms)
```

---

## 5. Known Limitations

- Priority is supported at the schema level (`DEFAULT 0`) as a tie-breaking extension point, but standard dashboard submissions all use `priority = 0` (pure FIFO).
- Queue scheduling uses lightweight PostgreSQL polling (`1.5s`) plus immediate `setImmediate()` wake-up on enqueue/completion rather than `LISTEN/NOTIFY`; this keeps connection management simple and crash-resilient while keeping local dispatch latency near-zero.
