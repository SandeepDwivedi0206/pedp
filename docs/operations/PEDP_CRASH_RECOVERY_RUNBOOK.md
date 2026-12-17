# PEDP — Crash Recovery & Orphan Process Reconciliation Runbook

**Repository:** `SandeepDwivedi0206/pedp`  
**Module:** `backend/src/persistence/crashRecovery.js`  
**Startup Hook:** Automatically invoked by `backend/src/server.js` (`reconcileOnStartup()`) before the queue scheduler starts.

---

## 1. Core Safety Principle

> **CRITICAL:** PEDP **never** automatically replays a performance load test after a backend crash unless the previous execution is conclusively known NOT to have started (`execution_started = FALSE`). Any run with ambiguous or active execution state is reconciled, cleaned up, and marked `FAILED` with explicit diagnostic metadata (`recovery_status`, `failure_diagnostics`), requiring operator action to trigger a fresh run.

---

## 2. Recovery Scenarios & Exact Behavior

| Scenario | State Found at Startup | Recovery Action | Terminal Run Status | Auto-Replayed? |
|----------|------------------------|-----------------|---------------------|----------------|
| **R-01: Graceful restart with queued work** | `perf_runs.status = 'QUEUED'`, `execution_started = FALSE`, no PID | Left in `QUEUED`; scheduler resumes in FIFO order immediately after recovery. | Remains `QUEUED` → resumes | N/A (never started) |
| **R-02: Graceful `SIGTERM`/`SIGINT` while running** | Shutdown handler killed JMeter, closed egress proxy, deleted temp secrets, updated DB | Already persisted as `CANCELLED` (`GRACEFUL_SHUTDOWN_CANCELLED`). | `CANCELLED` | **NO** |
| **R-03: Abrupt crash (`SIGKILL`) with live orphaned JMeter JVM** | `RUNNING` / `STARTING` in DB or `.pedp-pid-*.json`; OS PID alive AND command line matches `runId`/`processFingerprint` + `JMeter` | Verified orphan JVM terminated (`SIGKILL` / `taskkill /T /F`), temp `.pedp-*` secrets/JMX/PID files removed, partial JTL reconciled. | `FAILED` (`ORPHAN_TERMINATED`) | **NO** |
| **R-04: Abrupt crash + OS PID reused by unrelated process** | Recorded PID is alive, but OS command line belongs to another process (e.g. `nginx`, `postgres`) | **Process is NOT killed** (PID reuse protection). Temp `.pedp-*` files cleaned, partial artifacts reconciled. | `FAILED` (`INTERRUPTED_PID_REUSED`) | **NO** |
| **R-05: Abrupt crash + JMeter already exited (ambiguous outcome)** | `execution_started = TRUE` (or `results.jtl` / `jmeter.log` exists), PID not alive | Partial JTL parsed & flagged `data_quality_status = 'partial'`, temp `.pedp-*` secrets deleted, proxy port recorded as stale. | `FAILED` (`INTERRUPTED_PROCESS_EXITED`) | **NO** |
| **R-06: Pre-launch lease expired before JMeter spawned** | `CLAIMED`, `execution_started = FALSE`, `lease_expires_at < NOW()`, `retry_count < max_retries` | Safely returned to `QUEUED` with `retry_count + 1` (zero load had been generated). | `QUEUED` | Safe pre-launch retry only |

---

## 3. PID Reuse Protection Mechanism

`verifyProcessOwnership()` in `backend/src/persistence/crashRecovery.js` NEVER trusts `process.kill(pid, 0)` alone:
1. Checks OS liveness (`process.kill(pid, 0)`).
2. Reads the live OS process command line:
   - **Linux / Docker:** `/proc/<pid>/cmdline`
   - **Windows:** `Get-CimInstance Win32_Process -Filter "ProcessId = <pid>"`
   - **macOS / BSD:** `ps -p <pid> -o args=`
3. Confirms BOTH:
   - The command line contains the run's unique `runId` or `processFingerprint`, AND
   - The command line matches a JMeter invocation (`jmeter`, `apachejmeter.jar`, or `run-test.sh`).
4. If the command line does not match (PID reused) or cannot be inspected, PEDP **refuses to send any signal** and records `pidReused: true` in `failure_diagnostics`.

---

## 4. Stale Proxy & Temporary Credential Cleanup

Because the P2.1 Authorizing Egress Proxy runs inside the backend Node.js process, any abrupt backend termination immediately closes the ephemeral `127.0.0.1:<port>` proxy socket (cutting off outbound JMeter network traffic automatically). On restart, `cleanupStaleRunTempArtifacts()` scans the interrupted run directory and unlinks all temporary dotfiles:
- `.pedp-secrets-<runId>.properties`
- `.pedp-run-<runId>.properties`
- `.pedp-pid-<runId>.json`
- `.pedp-custom-plan-<runId>.jmx`
- `.pedp-dd-plan-<runId>.jmx`

---

## 5. Operational Commands

### Inspect Recovery & Audit Events
```bash
curl -H "X-PEDP-Admin-Token: $ADMIN_API_TOKEN" \
  "http://localhost:3001/api/platform/audit?action=CRASH_RECOVERY_COMPLETED"
```

### Inspect Durable Queue & Active Leases
```bash
curl "http://localhost:3001/api/platform/queue"
```

### Inspect Interrupted Runs Directly in PostgreSQL
```sql
SELECT run_id, status, recovery_status, process_pid, data_quality_status, completed_at, recovery_notes
FROM perf_runs
WHERE recovery_status IS NOT NULL
ORDER BY updated_at DESC
LIMIT 20;
```

### Run Retention Cleanup (Dry Run First)
```bash
curl -X POST -H "X-PEDP-Admin-Token: $ADMIN_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"dryRun": true}' \
  "http://localhost:3001/api/platform/retention/run"
```

---

## 6. Known Limitations

- If a container host experiences an unclean OS power loss while a JMeter process ran inside a separate container (`pedp-jmeter` CLI profile), the backend container cannot inspect PIDs inside a different PID namespace; those external CLI runs are reconciled solely via PostgreSQL lease expiration and disk artifact inspection.
- Operators must explicitly re-trigger any run marked `FAILED` with `recovery_status IN ('ORPHAN_TERMINATED', 'INTERRUPTED_PID_REUSED', 'INTERRUPTED_PROCESS_EXITED', 'INTERRUPTED_AMBIGUOUS')`.
