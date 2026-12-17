# Datadog Monitoring & Observability Guide

PEDP supports **full end-to-end Datadog observability** across Apache JMeter, the Node.js Sample Billing API, PostgreSQL 16, and Docker containers — while gracefully operating in **`local-fallback` mode** when `DD_API_KEY` is not supplied.

> **Credential Safety:** Never commit `DD_API_KEY` or `DD_APP_KEY` to source control. Always use a dedicated Datadog demo/sandbox account via `.env` (which is gitignored).

---

## 1. Observability Architecture & Tagging Standard

Every telemetry stream emitted by PEDP attaches a consistent tag taxonomy for cross-signal correlation in Datadog:

| Tag | Example Value | Applied To |
|-----|---------------|------------|
| `environment` | `performance-demo` | Agent, APM, DogStatsD, JMeter, PostgreSQL |
| `application` | `sample-billing` | APM, DogStatsD, JMeter |
| `service` | `pedp-billing-api` | APM traces & service catalog |
| `test_type` | `smoke` / `load` / `stress` / `spike` / `endurance` / `billing-workflow` | APM spans (via `X-PEDP-Test-Type`), DogStatsD, JMeter |
| `scenario` | `load` / `billing-workflow` / etc. | APM spans (via `X-PEDP-Scenario`), DogStatsD, JMeter |

---

## 2. Four Instrumented Telemetry Streams

1. **Node.js APM Distributed Tracing (`backend/src/monitoring/tracer.js`)**
   - Initialized on line 1 of `backend/src/server.js` using `dd-trace`.
   - Lazy-loads only when `DD_API_KEY` is set AND `DD_TRACE_ENABLED=true`.
   - Captures Express HTTP spans, PostgreSQL (`pg`) SQL spans (including `pg_sleep` slow queries during bottleneck demos!), Redis spans, and attaches `pedp.scenario`, `pedp.test_type`, and `pedp.run_id` tags from request headers.
2. **Custom Application & DB Metrics (`backend/src/monitoring/dogstatsd.js`)**
   - Uses `hot-shots` over UDP (`datadog-agent:8125`) to emit:
     - `pedp.http.requests.count`, `pedp.http.requests.errors`, `pedp.http.request.duration_ms`
     - `pedp.db.query.count`, `pedp.db.query.duration_ms`, `pedp.db.pool.total`, `pedp.db.pool.idle`, `pedp.db.pool.waiting`
     - `pedp.process.cpu_percent`, `pedp.process.rss_mb`, `pedp.process.heap_used_mb`
3. **JMeter Datadog Backend Listener (`org.datadog.jmeter.plugins.DatadogBackendClient`)**
   - Pre-installed (`jmeter-datadog-backend-listener-1.0.0.jar`) and wired into all 6 JMX plans using `${__P(DD_API_KEY,)}`.
   - `run-test.sh` automatically enables it when `DD_API_KEY` is present (`DD_JMETER_ENABLED=auto`) and safely disables it in `local-fallback` mode.
4. **Infrastructure & PostgreSQL Agent Checks (`monitoring/datadog/`)**
   - `monitoring/datadog/datadog.yaml`: Enables APM, DogStatsD non-local traffic, process/container collection, and regex secret scrubbing.
   - `monitoring/datadog/conf.d/postgres.d/conf.yaml`: Monitors `postgres:5432` (`pedp_billing`) using environment-substituted credentials (`%%env_POSTGRES_USER%%` / `%%env_POSTGRES_PASSWORD%%`).

---

## 3. Enabling Live Datadog Mode

```powershell
# 1. Configure .env with your dedicated Datadog demo credentials
#    DD_API_KEY=<demo-api-key>
#    DD_APP_KEY=<demo-app-key>   # Required only for dashboard import CLI
#    DD_SITE=datadoghq.com       # Or datadoghq.eu / us5.datadoghq.com

# 2. Start the full stack with the Datadog Agent profile
docker compose --profile datadog up -d --build

# 3. Confirm backend switched from local-fallback to datadog
(Invoke-RestMethod http://localhost:3001/api/metrics).observability
```

---

## 4. Importing the 14-Widget Enterprise Dashboard

`monitoring/datadog/pedp-dashboard.json` defines **4 executive widget groups**, **14 visualizations** (API latency/throughput/errors, JMeter virtual users & transaction latencies, PostgreSQL queries/pool/locks, Container CPU & Memory), and **5 template variables** (`env`, `service`, `test_type`, `scenario`, `host`).

```powershell
# Validate JSON structure and widget count offline (no API keys required)
node monitoring/datadog/import-dashboard.js --dry-run

# Import directly into your Datadog demo organization
node monitoring/datadog/import-dashboard.js
```

---

## 5. Local Fallback Verification (No Datadog Account Needed)

When `DD_API_KEY` is blank:
- `GET /api/metrics` reports `observability.mode: "local-fallback"` with zero secrets exposed.
- All HTTP percentiles, DB query/pool metrics, CPU %, memory %, and a 120-point rolling time-series history are still computed in real time and rendered in the React Dashboard (`http://localhost:3000`).
- Automated verification: `npm --prefix backend test` includes `tests/unit/monitoring.test.js` asserting fallback behavior, tag sanitization, and zero hardcoded secrets across all Datadog configs.
