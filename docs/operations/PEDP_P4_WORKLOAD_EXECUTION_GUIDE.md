# PEDP P4.2 — Workload Designer & Execution Operations Guide

## 1. Overview

This guide explains how performance engineers design, validate, preview, and execute versioned workloads, multi-step API journeys, and CSV datasets in PEDP P4.2 while preserving all P1/P2/P2.1/P3/P4.1 security and measurement guardrails.

---

## 2. Using the Workload Designer (Frontend)

Open the **Test Runner** tab and switch the mode selector from **Predefined Scenarios (6)** to **Workload & Journey Designer (P4.2)**.

All 6 predefined scenarios (`smoke`, `load`, `stress`, `spike`, `endurance`, `billing-workflow`) remain fully operational under the Predefined Scenarios mode.

### Step-by-Step Workflow

1. **Select Application & Environment (`WorkloadBasicSettings`):**
   - Choose an authorized application (e.g., `sample-billing`) and environment.
   - Select Workload Pattern (`smoke`, `load`, `stress`, `spike`, `endurance`, `custom`), Load Model (`vu` or `rps`), target VUs or target RPS, concurrency limit (for RPS), ramp-up, duration, think time, warm-up, and cool-down.
2. **Configure Sequential Stages (`WorkloadStagesEditor`):**
   - Add, edit, reorder (`Up`/`Down`), or remove sequential stages.
   - Stage durations are validated against platform and environment caps.
3. **Build Multi-Step API Journey (`JourneyBuilder` & `JourneyStepEditor`):**
   - Load an existing journey or create/version a new one.
   - Add ordered steps (`http_request`, `think_time`, `assertion`).
   - Configure relative paths (starting with `/`), query parameters, non-sensitive headers, JSON payloads with `{{param}}` placeholders, expected status codes, timeouts, JSONPath/Header correlation extractors (with `Required` flag), and status/JSONPath assertions.
   - Save creates immutable v1 (or increments to v2, v3, ... on update).
4. **Upload & Bind CSV Dataset (`DatasetManager`):**
   - Upload a UTF-8 CSV file (or bind an existing dataset scoped to the application).
   - Select Allocation Mode (`sequential`, `random`, `per_vu`) and Exhaustion Policy (`stop_thread`, `stop_test`, `recycle`).
   - Use **Validate** to re-verify on-disk SHA-256 checksum integrity at any time.
5. **Validate & Preview (`WorkloadValidationPanel` & `ExecutionPreview`):**
   - Click **Validate & Preview** (`POST /api/workloads/preview`).
   - Review the authoritative backend preview: target host, effective workload policy (caps), stage timeline, journey step count, dataset checksum & exhaustion policy, and execution engine (`jmeter`).
   - Note the explicit distinction: preview values are **configured workload targets**, never predicted or achieved performance metrics.
6. **Submit Execution:**
   - Click **Submit Compiled Execution**.
   - The backend revalidates target authorization, effective policy, dataset SHA-256 checksum, seals the `ExecutionContract`, compiles and validates the JMX, and submits the run to the single P3 durable queue (`testExecutionService.js`).

---

## 3. End-to-End API Flow (CLI / Automation)

All mutating endpoints require `X-PEDP-Admin-Token`:

```bash
# 1. Create an immutable journey (v1)
POST /api/journeys

# 2. Upload a validated CSV dataset (v1)
POST /api/datasets

# 3. Create an immutable workload (v1)
POST /api/workloads

# 4. Preview configured execution & effective policy
POST /api/workloads/preview

# 5. Submit compiled execution to the durable queue
POST /api/tests/runs
{
  "workloadId": "billing-checkout-load",
  "workloadVersion": 1,
  "journeyId": "billing-checkout-journey",
  "journeyVersion": 1,
  "datasetId": "billing-claims-csv",
  "datasetVersion": 1,
  "applicationId": "sample-billing",
  "environmentId": "sample-billing-default"
}
```

---

## 4. Failure Handling & Troubleshooting

| Failure Condition | HTTP Status / Run State | Operator Action |
|---|---|---|
| Unauthorized target host / metadata IP / private CIDR not allowlisted | `403 Forbidden` (pre-enqueue) | Verify `PEDP_ALLOWED_TARGET_HOSTS`, `PEDP_ALLOWED_TARGET_CIDRS`, and `PEDP_ALLOW_PRIVATE_TARGETS` |
| Workload exceeds platform or environment cap (`PEDP_MAX_VUS`, `PEDP_MAX_RPS`, `PEDP_MAX_DURATION_SEC`, `PEDP_MAX_STAGES`) | `400 Bad Request` (pre-enqueue) | Reduce workload parameters or adjust environment policy within platform caps |
| Inline plaintext secret header or script/shell step in journey | `400 Bad Request` (pre-enqueue) | Move static credentials to encrypted Application/Environment credentials, or use `{{correlatedVar}}` for runtime tokens |
| Dataset CSV empty, malformed, duplicate column, formula injection, or over limit | `400 Bad Request` (pre-enqueue) | Clean CSV file or review `PEDP_MAX_DATASET_*` env limits |
| Dataset file missing or SHA-256 checksum mismatch on disk | `400 Bad Request` (pre-enqueue) | Run `POST /api/datasets/:id/validate` and re-upload clean dataset version |
| Compilation or post-compilation JMX validation failure | `400 Bad Request` (pre-enqueue) | Fix reported validation details; no partial run is created or queued |
| Redirect to unauthorized host/metadata during execution | Blocked at P2.1 Egress Proxy; recorded as failed sample in JTL | Inspect target application redirect behavior |
| Live emergency cancellation (`POST /api/tests/runs/:runId/stop`) | Run transitions to `CANCELLED` | JMeter JVM terminated cleanly; proxy closed; temp JMX, shuffled CSV copy, and `0600` credential properties deleted in `finally` |

---

## 5. Security Boundaries Summary

- **Network:** All JMeter traffic traverses the P2.1 Authorizing Egress Proxy with DNS pinning, SSRF/metadata blocking, and redirect blocking.
- **Credentials:** Encrypted at rest (AES-256-GCM), redacted from all API/audit responses, never written to `.jmx`, and cleaned up from temp property files immediately after execution.
- **Execution:** `spawn(..., { shell: false })` only; Safety Threshold Guard preserved; single authoritative `testExecutionService.js` durable queue; zero arbitrary script/shell execution.
- **Immutability & Auditability:** Every historical `perf_runs` record preserves `workload_id`/`workload_version`, `journey_id`/`journey_version`, `dataset_id`/`dataset_version`/`dataset_checksum_sha256`, and `execution_contract_json` protected by `ON DELETE RESTRICT` foreign keys.
