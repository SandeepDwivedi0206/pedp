# React + Chart.js Performance Dashboard Guide

The PEDP **Performance Engineering Dashboard** (`frontend/`) is a React 18 + Vite 6 + Chart.js 4 web application served via Nginx on [http://localhost:3000](http://localhost:3000). It polls live runtime telemetry from `/api/metrics` and `/health` and surfaces measured Apache JMeter and Dashboard-managed test executions from `/api/tests/*`.

---

## 1. Navigation Bar & Status Indicators (`Navbar.jsx`)

- **Backend Health Pill**: Live status (`HEALTHY` / `DEGRADED` / `OFFLINE`) from `GET /health`.
- **Observability Mode Pill**: Shows `Datadog Active` or `Local Fallback` based on `GET /api/metrics`.
- **Active Bottleneck Warning Badge**: Pulsing alert indicator whenever one or more Sprint 5 controlled bottleneck simulations are enabled (with active count).
- **Manual Refresh & Auto-Polling**: Refreshes live telemetry every 5 seconds automatically.

---

## 2. Dashboard Sections Overview

### Section A — Executive Overview (`ExecutiveOverview.jsx`)
- Displays top-level KPI cards: **Current Run / Status**, **Total Requests**, **Virtual Users**, **Throughput (req/s)**, **Average & P95 Response Time (ms)**, and **Error Rate (%)**.
- Explicitly labels the **measured data source** (`measured-jmeter-jtl`, `measured-managed-load`, or `live-runtime-metrics`) so stakeholders always know where numbers originate.

### Test Execution Manager (`TestRunnerPanel.jsx`)
- Launches controlled load tests directly from the UI without shell access:
  - **Scenario selector**: Strictly allowlisted (`smoke`, `load`, `stress`, `spike`, `endurance`, `billing-workflow`).
  - **Parameters**: Virtual Users, Ramp-Up (s), Duration (s), Think Time (ms), and customizable workload weights for `billing-workflow`.
  - **Admin Token**: Requires `X-PEDP-Admin-Token` (default local dev token: `pedp_local_admin_token`).
  - **Safety Controls**: Singleton execution lock (returns HTTP `409` if a run is already active), real-time progress indicator, **Stop Active Run** button, and audit trail (`GET /api/tests/audit`).

### Bottleneck Simulation Lab & Optimization Controls (`BottleneckControlsPanel.jsx`)
- **5 Controlled Bottleneck Toggles** (all OFF by default): Slow DB Queries (`pg_sleep`), Artificial API Latency + Jitter, CPU Burn (`pbkdf2Sync`), Error Injection (% + HTTP status), and DB Pool Contention — plus a one-click **Reset All Bottlenecks** button.
- **2 Real Performance Optimizations**:
  - **PostgreSQL Secondary Indexes**: Drop or restore all 8 indexes from `02_indexes.sql` and view live `EXPLAIN ANALYZE` execution plans and query timings inline.
  - **Financial Report TTL Caching**: Toggle `GET /api/reports/financial` response caching (Redis or automatic in-memory fallback) with configurable TTL and live Hit/Miss counters.

### Section B — API Performance (`ApiPerformanceSection.jsx`)
- Endpoint-wise **Latency Chart** (Avg / P95 / P99 ms grouped bar chart) and **Throughput Chart** (req/s).
- **HTTP Status Distribution** doughnut chart (`2xx`, `4xx`, `5xx`).
- **Slowest APIs Table** sorted by P95 latency for rapid bottleneck triage.

### Section C — Infrastructure & Database Monitoring (`InfrastructureSection.jsx`)
- Live Node.js process **CPU %**, **RSS / Heap Used (MB)**, and container/host **Memory %**.
- PostgreSQL health, query count, Avg & P95 SQL execution latency, and a Chart.js **Connection Pool Breakdown** (`Active`, `Idle`, `Waiting`).

### Section D — Performance Trends (`PerformanceTrendsSection.jsx`)
- 4 interactive Chart.js time-series graphs sourced from real 2-second JTL buckets (for the selected test run) or live rolling `/api/metrics` history:
  1. **Response Time Trend** (Avg & P95 ms)
  2. **Throughput Trend** (req/s)
  3. **Error Rate Trend** (%)
  4. **Concurrent Virtual Users** (Active Threads)

### Section E — Automated Bottleneck Analysis & Executive Verdict (`BottleneckAnalysisSection.jsx`)
- Backed by `GET /api/tests/runs/:runId/analysis` (`analysis/analyzer.js`).
- Displays the official **Verdict Badge (`PASS` / `WARN` / `FAIL`)** and lets engineers adjust thresholds live (**P95**, **P99**, **Error Rate %**, **DB P95**, **CPU %**, **Memory %**).
- Clearly separates **Observed Measurements** from **Hypothesis (unverified root cause)** and **Verification Steps**, followed by **Prioritized Optimization Recommendations**.
- Includes one-click **HTML Report ↗**, **JSON ↓**, and **CSV ↓** export buttons.

### Section F — Test Execution History & Before-vs-After Comparison (`TestHistorySection.jsx`)
- Lists every recorded run discovered in `jmeter/results/`. Clicking any row updates Sections A, B, D, and E across the dashboard.
- Provides direct per-run report links: **Executive HTML ↗**, **JSON**, **CSV**, and native **JMeter HTML Dashboard ↗**.
- **Before-and-After Comparison Panel**: Select any **Baseline (Before)** and **Candidate (After)** execution to compute measured deltas (`Avg`, `P95`, `P99`, `Throughput`, `Error Rate`), render a side-by-side Chart.js comparison bar chart, and export a **Before-vs-After Comparison Executive Report (HTML / JSON / CSV)**.
