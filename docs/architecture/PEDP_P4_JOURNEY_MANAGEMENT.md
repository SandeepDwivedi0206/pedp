# PEDP P4.2 — Journey Management & Correlation Architecture

## 1. Purpose

PEDP P4.2 turns the P4.1 engine-independent journey domain (`perf_journeys`, `perf_journey_steps`) into a complete, versioned, security-hardened API journey management and response-correlation subsystem.

Journeys represent ordered multi-step user workflows that execute against an authorized application environment without embedding engine-specific syntax, inline plaintext secrets, or executable scripts.

---

## 2. Supported Step Types

Every journey contains an ordered array of steps (`stepOrder` starting at `1`, maximum 50 steps per journey):

| Step Type | Purpose | Key Configuration Fields |
|---|---|---|
| `http_request` | Execute an HTTP(S) call against the target environment | `method` (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`), relative `path` (must start with `/`), `queryParams`, `headers`, `payloadTemplate`, `expectedStatusCodes`, `timeoutMs` (100–120000 ms), `extractors`, `assertions` |
| `think_time` | Pause a virtual user between requests | `thinkTimeMs` (0–300000 ms) |
| `assertion` | Evaluate status or JSONPath assertions against the prior response | `assertions` (`status_code`, `json_path`) |

### Explicitly Unsupported / Forbidden Step Types
- Arbitrary shell execution (`shell`, `exec`, `cmd`, `bash`, `os_process`)
- Embedded scripting (`javascript`, `groovy`, `beanshell`, `jsr223`, `python`, `script`)
- Absolute URLs or host-overriding paths (`http://...`, `https://...`, `//host/...`, `..` path traversal)
- JMeter function injection (`${__...}`) anywhere in paths, headers, query parameters, or bodies

---

## 3. Data Parameterization (`{{param}}`)

Journey HTTP steps support safe placeholder references using `{{variableName}}` syntax (matching `^[a-zA-Z_][a-zA-Z0-9_]{0,63}$`) in:
- `path` (e.g., `/api/claims/{{claimId}}`)
- `queryParams` (e.g., `memberId={{memberId}}`)
- `headers` (e.g., `X-Correlation-Id: {{traceId}}`)
- `payloadTemplate` (e.g., `{"claimId":"{{claimId}}","amount":{{paymentAmount}}}`)

Parameters may be supplied either by:
1. A bound **CSV Dataset** column (`perf_datasets`), or
2. A **Correlation Extractor** produced by an earlier step in the same journey.

During JMeter compilation, `{{var}}` is deterministically translated into `${var}` with strict XML escaping. No arbitrary expression evaluation is permitted.

---

## 4. Correlation & Response Assertions

### Supported Extractors (`step.extractors[]`)

| Type | Source | Configuration | Runtime Behavior |
|---|---|---|---|
| `json_path` | JSON response body | `name`, `expression` (valid JSONPath starting with `$`), `defaultValue`, `required` (boolean) | Extracts matching value into per-VU execution context via JMeter `JSONPostProcessor` |
| `header` | HTTP response headers | `name`, `headerName` (RFC-safe header token), `defaultValue`, `required` (boolean) | Extracts header value into per-VU execution context via JMeter `RegexExtractor` (`useHeaders=true`) |

### Required Correlation Failure Behavior
When `required: true` on an extractor:
- The compiler generates a deterministic sentinel default (`__PEDP_CORRELATION_MISSING__`) and attaches a `ResponseAssertion` scoped to the extracted variable (`Assertion.scope=variable`).
- If extraction fails, the assertion fails cleanly and the step's failure is recorded in JTL without executing downstream requests with undefined/corrupt tokens.

### Supported Assertions (`step.assertions[]`)

| Type | Configuration | Compiled Component |
|---|---|---|
| `status_code` | `expected` (HTTP status code or list of status codes) | JMeter `ResponseAssertion` (`Assertion.response_code`) |
| `json_path` | `expression` (JSONPath), `expected` (optional value match) | JMeter `JSONPathAssertion` |

### Secret Handling in Correlation
- Static/plaintext values in sensitive headers (`Authorization`, `X-API-Key`, `X-Auth-*`, `Cookie`, `*Token*`, `*Secret*`, `*Password*`) are **rejected** by the journey validator.
- Dynamic correlation references (`{{sessionToken}}` or `Bearer {{sessionToken}}`) are permitted because they contain zero static secrets and resolve strictly at runtime in JMeter's per-VU memory.
- Runtime extracted tokens are **never** persisted to PostgreSQL, audit events, or execution metadata.
- Static application/environment credentials continue to be resolved from the P1 AES-256-GCM encrypted credential store and injected at runtime via JMeter properties (`${__P(PEDP_CUSTOM_HEADER_N)}`) and temporary `0600` property files cleaned up in `finally`.

---

## 5. Immutable Versioning & PostgreSQL Persistence

Implemented in `backend/src/persistence/journeyRepository.js` and `database/migrations/006_perf_workload_designer_extensions.sql`:

- Every journey has a logical `journey_key` and monotonically increasing `version` (`UNIQUE (journey_key, version)`).
- `PUT /api/journeys/:id` and `POST /api/journeys/:id/versions` **never** overwrite an existing version; both create a new immutable version (`version + 1`) inside a serializable transaction protected by `pg_advisory_xact_lock(hashtext('jrn:' || journey_key))`.
- PostgreSQL `BEFORE UPDATE` triggers (`trg_perf_journeys_immutable`, `trg_perf_journey_steps_immutable`) block any direct SQL mutation of immutable definition columns (`name`, `description`, `definition_hash`, `steps_json`, `step_order`, `step_type`, `http_method`, `path_template`, etc.). Only lifecycle soft-delete (`is_active`, `archived_at`) is permitted on `perf_journeys`.
- `perf_runs.journey_id` references `perf_journeys(id) ON DELETE RESTRICT`, guaranteeing historical runs retain their exact journey version permanently.

---

## 6. REST API Endpoints (`/api/journeys`)

All write endpoints require `X-PEDP-Admin-Token` (`requireAdminAuth`).

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/journeys` | List active latest-version journeys (filterable by `applicationId`, `includeArchived`) |
| `POST` | `/api/journeys` | Create journey v1 (409 on duplicate `journeyId`) |
| `POST` | `/api/journeys/validate` | Dry-run validate and normalize a journey definition without persisting |
| `GET` | `/api/journeys/:id` | Fetch latest version (or `?version=N`) with ordered steps |
| `PUT` | `/api/journeys/:id` | Publish a new immutable version (`version + 1`) — returns `201` |
| `GET` | `/api/journeys/:id/versions` | List all immutable versions of a journey |
| `POST` | `/api/journeys/:id/versions` | Explicitly publish a new immutable version (`version + 1`) — returns `201` |
| `DELETE` | `/api/journeys/:id` | Soft-archive journey (`is_active = FALSE`); preserves historical run references |
