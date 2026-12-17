# Performance Engineering Demo Platform (PEDP)

An isolated, enterprise-grade **Performance Engineering & Observability Demonstration Platform** built around a synthetic Billing REST API, PostgreSQL 16, Apache JMeter 5.6.3, Docker Compose, React 18 + Chart.js 4, Datadog (with graceful local fallback), and an Automated Analysis & Executive Reporting Engine.

> **Data Safety & Isolation Guarantee:** All data generated and processed by PEDP is **100% synthetic** (`CLM-SYN-*`, `PAY-SYN-*`, `ACC-SYN-*`, `FND-SYN-*`, `PRV-SYN-*`, `BILL-*`). Zero real patient, client, or production credentials or records are ever accessed.

---

## Platform Capabilities (All 7 Sprints Complete)

- **Sample Billing REST API & PostgreSQL 16** (`backend/`, `database/`): Node.js 22 + Express REST API on port `3001` with validation, pagination, filtering, transactional payment processing, financial aggregations, live `/api/metrics`, and a deterministic seeder generating **10,000 synthetic claims** and **5,000 synthetic payments** across 8 performance indexes.
- **Apache JMeter 5.6.3 Load Testing Framework** (`jmeter/`): Isolated container with official Datadog Backend Listener plugin (`1.0.0`), **6 parameterized JMX scenarios** (`smoke`, `load`, `stress` with Safety Threshold Guard, `spike`, `endurance`, `billing-workflow`), synthetic CSV datasets, unique timestamped outputs, JMeter HTML Dashboards, and `run-metadata.json`.
- **Datadog Observability + Local Fallback** (`monitoring/datadog/`): Optional `datadog-agent` profile (`--profile datadog`), Node.js APM (`dd-trace`), DogStatsD custom metrics (`hot-shots`), PostgreSQL monitoring, consistent PEDP tags, and a ready-to-import **14-widget Datadog Dashboard JSON** — works seamlessly offline in `local-fallback` mode when `DD_API_KEY` is unset.
- **React + Chart.js Enterprise Dashboard** (`frontend/`): Served via Nginx on **`http://localhost:3000`** with Executive Overview (Section A), API Performance (Section B), Infrastructure & PostgreSQL Pool Monitoring (Section C), 4 Live/JTL Time-Series Trend Graphs (Section D), Automated Bottleneck Analysis & Thresholds (Section E), Test History & Before-vs-After Comparison (Section F), Admin-protected Test Execution Manager, and Bottleneck/Optimization Lab.
- **Controlled Bottleneck Simulation & Real Optimizations** (`backend/src/services/`): 5 safe, demo-only simulations (Slow DB Queries via `pg_sleep`, Artificial Latency + Jitter, Bounded CPU Burn, Error Injection, DB Pool Contention — all OFF by default and blocked in non-demo production) paired with real PostgreSQL secondary index toggling (`EXPLAIN ANALYZE`) and Financial Report TTL caching (Redis `--profile cache` or automatic in-memory fallback).
- **Automated Performance Analysis & Executive Reports** (`analysis/`, `reports/`): Evaluates measured telemetry against configurable thresholds (`PASS`/`WARN`/`FAIL`), strictly separating observed measurements from labeled hypotheses, and produces **14-section print-ready HTML**, **JSON**, and **CSV** reports automatically after every JMeter run and on demand via the dashboard and REST API.

---

## Quick Start

```powershell
# 1. Optional: copy environment template
Copy-Item .env.example .env

# 2. Start PostgreSQL 16, synthetic DB seeder, Billing API (:3001), and React Dashboard (:3000)
docker compose up -d --build

# 3. Verify health & open the Performance Dashboard
Invoke-RestMethod http://localhost:3001/health
Start-Process http://localhost:3000
```

- **Default Local Admin Token** (for Dashboard Test Runner, Bottleneck Lab, and Optimizations): `pedp_local_admin_token`
- **Build & run JMeter scenarios**:
  ```powershell
  docker compose --profile jmeter build jmeter
  .\jmeter\scripts\run-test.ps1 -Scenario smoke -Users 5 -Duration 30 -RampUp 5
  .\jmeter\scripts\run-test.ps1 -Scenario load -Users 25 -Duration 60 -RampUp 10
  ```

---

## Running All Automated Verification Suites

```powershell
npm --prefix backend test                               # 37 Backend unit & API tests
npm --prefix backend run test:integration               # Live Docker Compose integration tests
node --test jmeter/scripts/test-jmeter-framework.js     # 4 JMeter framework & JMX tests
node analysis/test-analysis.js                          # 5 Analysis & Executive Report tests
```

---

## Documentation Suite (`docs/`)

| Document | Purpose |
|----------|---------|
| [`docs/architecture.md`](docs/architecture.md) | System architecture diagram, Docker topology, repository layout & security boundaries |
| [`docs/setup-guide.md`](docs/setup-guide.md) | Prerequisites, Quick Start, optional profiles (`jmeter`, `cache`, `datadog`), troubleshooting |
| [`docs/jmeter-guide.md`](docs/jmeter-guide.md) | All 6 JMX test plans, parameters, synthetic CSV datasets, Safety Guard & artifacts |
| [`docs/datadog-integration-guide.md`](docs/datadog-integration-guide.md) | Datadog Agent, APM, DogStatsD, PostgreSQL check, 14-widget dashboard & local fallback |
| [`docs/dashboard-guide.md`](docs/dashboard-guide.md) | React + Chart.js dashboard Sections A–F, Test Runner, Analysis & Report downloads |
| [`docs/bottleneck-demo-guide.md`](docs/bottleneck-demo-guide.md) | Step-by-step Baseline → Degraded → Optimized walkthrough & reference measured results |
| [`docs/demo-script.md`](docs/demo-script.md) | **15-minute live stakeholder presentation script** with talking points & fallback plan |
| [`docs/production-adoption-roadmap.md`](docs/production-adoption-roadmap.md) | Phased roadmap from isolated PEDP demo to enterprise CI/CD performance gates & SLOs |
| [`docs/IMPLEMENTATION_CHECKLIST.md`](docs/IMPLEMENTATION_CHECKLIST.md) | Complete 7-sprint implementation record |
