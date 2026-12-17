# PEDP P5 — Datadog Integration Architecture

## 1. Supported Datadog APIs & Regional Sites

The Datadog adapter (`backend/src/observability/providers/datadog/`) communicates exclusively over HTTPS with documented Datadog REST APIs:

| Operation | Datadog Endpoint | Auth Headers |
|---|---|---|
| Credential & Health Validation | `GET /api/v1/validate` | `DD-API-KEY`, `DD-APPLICATION-KEY` |
| Time-Series Metrics (APM, Infra, DB, Runtime) | `GET /api/v1/query` | `DD-API-KEY`, `DD-APPLICATION-KEY` |
| Distributed Trace Span Search | `POST /api/v2/spans/events/search` | `DD-API-KEY`, `DD-APPLICATION-KEY` |

### Allowlisted Datadog Sites (SSRF-Safe)
- `datadoghq.com` (`US1` — `https://api.datadoghq.com`)
- `us3.datadoghq.com` (`US3` — `https://api.us3.datadoghq.com`)
- `us5.datadoghq.com` (`US5` — `https://api.us5.datadoghq.com`)
- `datadoghq.eu` (`EU1` — `https://api.datadoghq.eu`)
- `ap1.datadoghq.com` (`AP1` — `https://api.ap1.datadoghq.com`)
- `ddog-gov.com` (`US1-FED` — `https://api.ddog-gov.com`)

Arbitrary custom `baseUrl` values are rejected at validation time, and any HTTP `3xx` redirect returned by an upstream endpoint is blocked (`PROVIDER_REDIRECT_BLOCKED`).

---

## 2. Domain Metric Mapping

| Domain | Canonical Metrics | Default Datadog Source Metrics |
|---|---|---|
| **APM** | `apm.request.throughput`, `apm.request.count`, `apm.error.count`, `apm.error.rate`, `apm.latency.avg`, `apm.latency.p50`, `apm.latency.p90`, `apm.latency.p95`, `apm.latency.p99`, `apm.endpoint.latency.p95`, `apm.http.status.count` | `trace.http.request.hits`, `trace.http.request.errors`, `trace.http.request.duration` (grouped by `resource_name` and `http.status_code`) |
| **Infrastructure** | `infra.cpu.utilization`, `infra.cpu.saturation`, `infra.memory.utilization`, `infra.memory.available`, `infra.process.cpu`, `infra.process.memory`, `infra.network.ingress`, `infra.network.egress`, `infra.network.packet_errors`, `infra.disk.utilization`, `infra.disk.io`, `infra.disk.latency`, `infra.container.cpu`, `infra.container.memory`, `infra.container.memory_limit`, `infra.container.restarts` | `system.cpu.user`, `system.load.1`, `system.mem.pct_usable`, `system.mem.usable`, `process.stat.*`, `system.net.*`, `system.disk.in_use`, `system.io.*`, `container.*` |
| **Target Database (PostgreSQL)** | `db.connections.active`, `db.connections.idle`, `db.pool.utilization`, `db.pool.wait_time`, `db.query.latency`, `db.query.slow_count`, `db.query.throughput`, `db.locks.waiting`, `db.deadlocks.count`, `db.cpu.utilization`, `db.memory.utilization` | `postgresql.connections`, `postgresql.connections.idle`, `postgresql.percent_usage_connections`, `postgresql.connections.wait_time`, `postgresql.queries.time`, `postgresql.queries.slow`, `postgresql.queries.count`, `postgresql.locks`, `postgresql.deadlocks` |
| **Node.js Runtime** | `runtime.event_loop.lag`, `runtime.memory.heap_used`, `runtime.memory.heap_total`, `runtime.memory.external`, `runtime.memory.rss`, `runtime.gc.duration`, `runtime.gc.frequency`, `runtime.process.cpu`, `runtime.process.uptime` | `runtime.node.event_loop.delay.avg`, `runtime.node.mem.*`, `runtime.node.gc.*`, `runtime.node.cpu.total`, `runtime.node.process.uptime` |

Administrators may override individual canonical metric names/aggregations per mapping via `customMetricQueries` (strictly validated against canonical keys and `^[a-zA-Z][a-zA-Z0-9_.]{1,120}$`).

---

## 3. Capability Discovery, Fault Tolerance & Circuit Breaker

- **Capability Discovery:** Not every Datadog account enables DBM, Containers, or Runtime Metrics. Each domain reports explicit availability (`available`, `partial`, `unavailable`, `unsupported`). Empty `series: []` responses remain `unavailable` (`null`), never `0`.
- **Bounded Concurrency:** Queries within each domain execute with `PEDP_OBS_MAX_CONCURRENCY` (default 4) worker slots.
- **Retry with Exponential Backoff + Jitter:** Automatically retries HTTP `429` (honoring `Retry-After`), `5xx`, and network timeouts up to `PEDP_OBS_RETRY_COUNT`. Fails fast on `400`, `401`, and `403`.
- **Circuit Breaker:** Opens after `PEDP_OBS_CIRCUIT_THRESHOLD` consecutive provider errors, short-circuiting requests until `PEDP_OBS_CIRCUIT_RESET_MS` elapses (`HALF_OPEN` probe).

---

## 4. Distributed Traces & Deep Links

`queryTraces()` searches spans scoped to `service:<providerService> env:<providerEnv>` (plus optional `status:error` and `operation_name` filters), normalizes durations from nanoseconds to milliseconds, strips request/response bodies, SQL literals, and sensitive headers, classifies correlation per span, and generates validated Datadog UI links (`https://app.<site>/apm/traces?query=trace_id%3A<traceId>`).
