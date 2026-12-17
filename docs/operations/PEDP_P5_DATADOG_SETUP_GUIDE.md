# PEDP P5 — Datadog Setup & Application Mapping Guide

## 1. Prerequisites in Datadog

1. Create a dedicated **Datadog API Key** and **Datadog Application Key** scoped with read permissions:
   - `timeseries_query` (required for APM, Infrastructure, Database & Runtime metrics)
   - `apm_read` (required for Distributed Traces via `/api/v2/spans/events/search`)
2. Identify your Datadog regional site (`datadoghq.com`, `us3.datadoghq.com`, `us5.datadoghq.com`, `datadoghq.eu`, `ap1.datadoghq.com`, or `ddog-gov.com`).
3. Prefer storing keys as server environment variables (`DD_API_KEY`, `DD_APP_KEY`) and referencing them via `env:DD_API_KEY` / `env:DD_APP_KEY`, or store them encrypted at rest via PEDP's P1 AES-256-GCM credential vault.

---

## 2. Registering a Datadog Provider

### Via Dashboard UI
1. Open **Observability & APM** -> **Providers & Mappings**.
2. Unlock Admin Controls (`X-PEDP-Admin-Token`).
3. Fill in Provider Key, Display Name, Datadog Site, API Key (or `env:DD_API_KEY`), and Application Key (or `env:DD_APP_KEY`), then click **Register Provider**.
4. Click **Health Check** to verify live connectivity via `GET /api/v1/validate`.

### Via REST API
```bash
curl -X POST http://localhost:3001/api/observability/providers \
  -H "Content-Type: application/json" \
  -H "X-PEDP-Admin-Token: $ADMIN_API_TOKEN" \
  -d '{
    "providerKey": "datadog-primary",
    "providerType": "datadog",
    "displayName": "Datadog Primary",
    "site": "datadoghq.com",
    "credentials": {
      "apiKey": "env:DD_API_KEY",
      "appKey": "env:DD_APP_KEY"
    }
  }'
```

---

## 3. Mapping a PEDP Application & Environment

```bash
curl -X POST http://localhost:3001/api/observability/mappings \
  -H "Content-Type: application/json" \
  -H "X-PEDP-Admin-Token: $ADMIN_API_TOKEN" \
  -d '{
    "mappingKey": "billing-staging-dd",
    "providerKey": "datadog-primary",
    "applicationId": "sample-billing",
    "environmentId": "sample-billing-default",
    "providerService": "pedp-billing-api",
    "providerEnv": "performance-demo",
    "infraEntities": [
      { "type": "host", "name": "billing-node-01" },
      { "type": "container", "name": "pedp-billing-api" }
    ],
    "dbConfig": {
      "engine": "postgresql",
      "targetDbInstance": "billing-pg-staging",
      "targetDbName": "pedp_billing"
    },
    "runtimeConfig": {
      "runtime": "nodejs",
      "instrumented": true
    },
    "customTags": {
      "team": "performance-engineering"
    }
  }'
```

### Enabling Exact Run-ID Correlation
Ensure your target application forwards/tags `X-PEDP-Run-Id` onto Datadog APM spans (`pedp.test_run_id`) or DogStatsD tags (`pedp_run_id`). PEDP's built-in synthetic Billing API already tags active spans automatically in `backend/src/middleware/metrics.js`.
