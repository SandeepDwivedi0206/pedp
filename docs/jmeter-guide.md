# Apache JMeter Load Testing Framework Guide

PEDP ships with an isolated, containerized **Apache JMeter 5.6.3** load testing framework (`jmeter/`) containing 6 enterprise-grade, parameterized JMX test plans, synthetic CSV datasets, official Datadog Backend Listener integration, and automated HTML/JSON/CSV executive report generation.

---

## 1. Container & Plugin Architecture

- **Base Image**: `node:20-alpine` + `openjdk17-jre` + Apache JMeter `5.6.3` (`jmeter/Dockerfile`)
- **Included Plugin**: Official `jmeter-datadog-backend-listener-1.0.0.jar` (`org.datadog.jmeter.plugins.DatadogBackendClient`)
- **CRLF-Safe Entrypoint**: `/usr/local/bin/pedp-jmeter-entrypoint` executes `/jmeter/scripts/run-test.sh` reliably even on Windows bind mounts.
- **JVM Defaults**: `-Xms256m -Xmx1024m -XX:+UseG1GC -Djava.awt.headless=true` (configurable via `JMETER_JVM_ARGS`).

Build once before executing scenarios:
```powershell
docker compose --profile jmeter build jmeter
```

---

## 2. The 6 Performance Test Scenarios

All JMX files live in `jmeter/test-plans/` and are generated reproducibly via `node jmeter/scripts/build-test-plans.js`:

| Scenario Key | File | Purpose | Default Load Profile | Key Features |
|--------------|------|---------|----------------------|--------------|
| `smoke` | `smoke-test.jmx` | Functional & latency sanity check | 3 VUs, 60s, ramp 10s | Exercises every endpoint (`GET/POST/PUT /api/claims`, `GET/POST /api/payments`, `GET /api/reports/financial`, `/health`, `/api/metrics`) |
| `load` | `load-test.jmx` | Steady-state expected traffic | 50 VUs, 300s, ramp 30s | Weighted mix of reads, writes, payments & reports; baseline reference |
| `stress` | `stress-test.jmx` | Breaking-point & capacity discovery | 4 stages: 50→100→150→200 VUs | Includes Groovy **Safety Threshold Guard** (auto-stops if error rate > `MAX_ERROR_RATE_PCT` or P95 > `MAX_P95_MS`) |
| `spike` | `spike-test.jmx` | Sudden surge & recovery resilience | 20 VU baseline + 150 VU burst | Validates latency recovery after traffic spike subsides |
| `endurance` | `endurance-test.jmx` | Soak / memory-leak & drift detection | 30 VUs, 1800s (30 min) | Dedicated background poller sampling `/health` and `/api/metrics` |
| `billing-workflow` | `billing-workflow-test.jmx` | Realistic weighted billing workflow | 40 VUs, 300s | Configurable Throughput Controllers (`WEIGHT_CLAIM_READ`, `WEIGHT_CLAIM_WRITE`, `WEIGHT_PAYMENT`, `WEIGHT_FINANCIAL_REPORT`) |

### Standard JMeter Components in Every Plan
- **HTTP Request Defaults** (`${__P(TARGET_PROTOCOL,http)}`, `${__P(TARGET_HOST,backend)}`, `${__P(TARGET_PORT,3001)}`)
- **HTTP Header Manager** injecting `X-PEDP-Scenario`, `X-PEDP-Test-Type`, and `X-PEDP-Run-Id` for Datadog APM span tagging
- **CSV Data Set Config** bound to synthetic datasets (`claims-lookup.csv`, `billing-payloads.csv`, `report-filters.csv`)
- **Response Assertions** validating HTTP 2xx status codes and JSON structure
- **JSON Extractor** correlating dynamically created `claimId` values into follow-up `PUT /api/claims/:id` and `POST /api/payments` requests
- **Transaction Controllers** (`TX_01_Health_Check` through `TX_07_Metrics_Snapshot`)
- **Constant Timer** (`${__P(THINK_TIME_MS,300)}`) + **Throughput Controllers**
- **Summary & Aggregate Report Listeners** + **Datadog Backend Listener** (`${__P(DD_API_KEY,)}` — zero hardcoded secrets)

---

## 3. Executing Tests

### Using the PowerShell Helper (`jmeter/scripts/run-test.ps1`)
```powershell
# Quick smoke test
.\jmeter\scripts\run-test.ps1 -Scenario smoke -Users 5 -Duration 30 -RampUp 5

# Steady-state load test
.\jmeter\scripts\run-test.ps1 -Scenario load -Users 50 -Duration 120 -RampUp 15

# Stress test with custom safety threshold
.\jmeter\scripts\run-test.ps1 -Scenario stress -ExtraProps @("-JMAX_ERROR_RATE_PCT=15", "-JMAX_P95_MS=5000")

# Custom weighted billing workflow
.\jmeter\scripts\run-test.ps1 -Scenario billing-workflow -Users 40 -Duration 180 `
  -ExtraProps @("-JWEIGHT_CLAIM_READ=35", "-JWEIGHT_CLAIM_WRITE=25", "-JWEIGHT_PAYMENT=20", "-JWEIGHT_FINANCIAL_REPORT=20")
```

### Direct Docker Compose CLI (Bash / PowerShell)
```powershell
docker compose --profile jmeter run --rm jmeter load -JUSERS=25 -JDURATION=60 -JRAMP_UP=10
```

> **Note:** Only `-JKEY=VALUE` properties are forwarded to JMeter by `run-test.sh`; unknown CLI flags are safely ignored and the scenario name is validated against the 6-item allowlist.

---

## 4. Synthetic CSV Test Datasets

Regenerate deterministic synthetic CSV files anytime via:
```powershell
node jmeter/scripts/generate-csv-data.js
```

| File | Rows | Purpose |
|------|------|---------|
| `jmeter/data/claims-lookup.csv` | 500 | Existing synthetic `CLM-SYN-*` IDs for `GET /api/claims/:id` |
| `jmeter/data/billing-payloads.csv` | 250 | Valid synthetic payloads (`ACC-SYN-*`, `FND-SYN-*`, `PRV-SYN-*`, `BILL-*`) for `POST /api/claims` & `POST /api/payments` |
| `jmeter/data/report-filters.csv` | 60 | Date range & funder filter combinations for `GET /api/reports/financial` |

---

## 5. Artifacts Produced Per Run

Every execution creates unique timestamped output directories with zero overwrites:

```text
jmeter/results/<scenario>-<YYYYMMDD-HHMMSS>-<hex>/
├── results.jtl            # Raw sample-by-sample JMeter CSV results
├── jmeter.log             # Full JMeter execution log
├── run-metadata.json      # Structured KPIs, percentiles, endpoint stats (written by validate-jtl.js)
└── html-report/
    └── index.html         # Native Apache JMeter HTML Dashboard (accessible via Dashboard Section F)

reports/<scenario>-<YYYYMMDD-HHMMSS>-<hex>/
├── executive-report.html      # 14-section print-ready executive report (auto-generated)
├── performance-summary.json   # Machine-readable JSON report (reportVersion 1.0.0)
└── endpoint-metrics.csv       # Overall & per-endpoint CSV metrics
```
