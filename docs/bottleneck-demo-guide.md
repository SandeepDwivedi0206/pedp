# Controlled Bottleneck Simulation & Optimization Demo Guide

PEDP provides a safe, reproducible **Before → Degraded → Optimized** engineering demonstration showing how bottlenecks manifest in JMeter metrics, the React Dashboard, PostgreSQL `EXPLAIN ANALYZE`, and Datadog APM — and how real optimizations recover performance.

> **Safety Guarantees:** All 5 simulations default to **OFF** on startup, affect **only** Billing API routes (`/api/claims`, `/api/payments`, `/api/reports` — never `/health`, `/api/metrics`, `/api/tests`, or `/api/admin`), require `X-PEDP-Admin-Token` + rate limiting + audit logging, and return **HTTP 403** if `NODE_ENV=production` without explicit `ENABLE_BOTTLENECK_SIMULATION=true`.

---

## 1. Available Bottleneck Simulations (`PUT /api/admin/bottlenecks`)

| Toggle | Parameters | Mechanism | Real-World Equivalent |
|--------|-----------|-----------|-----------------------|
| **Slow DB Query** | `enabled`, `delayMs` (0–3000 ms) | Executes `SELECT pg_sleep($1)` inside `db.query()` | Missing DB index, full table scan, or lock wait (visible as real PostgreSQL spans in APM) |
| **Artificial Latency** | `enabled`, `delayMs` (0–3000 ms), `jitterMs` (0–1000 ms) | Async delay with randomized jitter before handler | Slow upstream third-party gateway or network congestion |
| **CPU Burn** | `enabled`, `iterations` (1,000–150,000) | Bounded synchronous `crypto.pbkdf2Sync` | Synchronous serialization, heavy crypto, or unoptimized event-loop work |
| **Error Injection** | `enabled`, `errorRatePct` (0–100%), `statusCode` (500/502/503/504) | Returns JSON error + `X-PEDP-Simulated-Error: true` | Downstream outage, circuit-breaker trip, or bad deployment |
| **DB Pool Contention** | `enabled`, `holdConnections` (1 to `DB_POOL_MAX - 2`), `holdMs` (50–5000 ms) | Holds real pool connections briefly without starving `/health` | Exhausted PostgreSQL connection pool under burst traffic |

---

## 2. Real Optimization Controls

### A. PostgreSQL Secondary Index Toggling (`POST /api/admin/optimizations/indexes`)
- **Disable (`{ "enabled": false }`)**: Drops the 8 non-primary performance indexes defined in `database/init/02_indexes.sql` so PostgreSQL falls back to Sequential Scans on 10,000 claims / 5,000 payments.
- **Restore (`{ "enabled": true }`)**: Recreates all 8 indexes cleanly, runs `ANALYZE`, and returns live `EXPLAIN ANALYZE` output proving the planner switched back to Index Scans.

### B. Financial Report TTL Caching (`POST /api/admin/optimizations/cache`)
- Accelerates heavy multi-table aggregation queries on `GET /api/reports/financial`.
- Uses **Redis 7** when started with `--profile cache` (`REDIS_HOST=redis`), or seamlessly falls back to a bounded **in-memory TTL cache** (`backend/src/services/cacheService.js`).
- Exposes `X-PEDP-Cache: HIT | MISS | BYPASS` response headers and live Hit/Miss counters in `GET /api/admin/optimizations`.

---

## 3. Step-by-Step 3-Stage Live Demo (PowerShell or Dashboard UI)

All steps below can be clicked directly in the **React Dashboard** (`http://localhost:3000`, using token `pedp_local_admin_token`) or scripted via PowerShell:

### Stage 1 — Capture Clean Baseline
```powershell
$headers = @{ "X-PEDP-Admin-Token" = "pedp_local_admin_token"; "Content-Type" = "application/json" }
Invoke-RestMethod -Method Post -Uri http://localhost:3001/api/admin/bottlenecks/reset -Headers $headers
.\jmeter\scripts\run-test.ps1 -Scenario load -Users 20 -Duration 20 -RampUp 5
```

### Stage 2 — Inject Controlled Database Bottleneck (Degraded)
```powershell
# Drop performance indexes AND enable 250ms Slow DB Query simulation
Invoke-RestMethod -Method Post -Uri http://localhost:3001/api/admin/optimizations/indexes `
  -Headers $headers -Body '{"enabled":false}'
Invoke-RestMethod -Method Put -Uri http://localhost:3001/api/admin/bottlenecks `
  -Headers $headers -Body '{"slowDbQuery":{"enabled":true,"delayMs":250}}'

.\jmeter\scripts\run-test.ps1 -Scenario load -Users 20 -Duration 20 -RampUp 5
```
Observe in Dashboard **Section E**: Automated Verdict switches to **FAIL / WARN** with measured P95 and DB query latency findings!

### Stage 3 — Remediate & Optimize (Recovered)
```powershell
# Reset bottleneck, restore all 8 PostgreSQL indexes, and enable 30s Financial Report caching
Invoke-RestMethod -Method Post -Uri http://localhost:3001/api/admin/bottlenecks/reset -Headers $headers
Invoke-RestMethod -Method Post -Uri http://localhost:3001/api/admin/optimizations/indexes `
  -Headers $headers -Body '{"enabled":true}'
Invoke-RestMethod -Method Post -Uri http://localhost:3001/api/admin/optimizations/cache `
  -Headers $headers -Body '{"enabled":true,"ttlSeconds":30}'

.\jmeter\scripts\run-test.ps1 -Scenario load -Users 20 -Duration 20 -RampUp 5
```

---

## 4. Reference Measured Results (Verified Live on PEDP)

The following numbers were directly measured during Sprint 5 live 3-stage JMeter validation (20 VUs, 20s load scenario):

| Stage | P95 Response Time | Throughput | Error Rate | Measured Impact |
|-------|-------------------|------------|------------|-----------------|
| **1. Baseline** (Clean + 8 Indexes) | `18.0 ms` | `63.59 req/s` | `0.00%` | Healthy baseline |
| **2. Degraded** (`slowDbQuery=250ms`) | `266.1 ms` | `28.27 req/s` | `0.00%` | **+1,378% P95 latency**, **-55.5% throughput** |
| **3. Optimized** (Reset + 8 Indexes + Cache) | `22.1 ms` | `62.68 req/s` | `0.00%` | **-91.69% P95 latency**, **+121.72% throughput** vs. Degraded |

In Dashboard **Section F**, select the Degraded run as **Baseline (Before)** and the Optimized run as **Candidate (After)**, then click **Open Comparison HTML Report ↗** to present the full 14-section executive comparison report!
