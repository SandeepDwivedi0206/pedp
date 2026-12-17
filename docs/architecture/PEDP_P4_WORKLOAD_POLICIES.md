# PEDP P4.1 — Workload Validation Rules & Safety Policies

## 1. Server-Side Enforcement Principle

All workload bounds, structural constraints, environment restrictions, and target authorizations are enforced **deterministically on the backend** (`backend/src/workload/workloadPolicy.js` and `backend/src/workload/workloadValidator.js`). Frontend validation is purely advisory; any invalid, conflicting, or over-limit payload is rejected with `400 ValidationError` or `403 TargetNotAuthorized` before database persistence or queue submission.

AI modules must never override, relax, or bypass these deterministic checks.

---

## 2. Centralized Platform Policy Environment Variables

Configured via environment variables (parsed in `backend/src/config/env.js` and read live by `getPlatformWorkloadPolicy()`):

| Environment Variable | Safe Default | Description |
|---|---|---|
| `PEDP_MAX_VUS` | `200` | Maximum concurrent Virtual Users (`virtualUsers`, stage `targetVus`, or `concurrencyLimit`) |
| `PEDP_MAX_RPS` | `500` | Maximum target arrival rate in Requests Per Second (`targetRps` or stage `targetRps`) |
| `PEDP_MAX_TEST_DURATION_SECONDS` | `3600` | Maximum total execution duration in seconds, **including** `warmUpSeconds` + active stage/test `durationSeconds` + `coolDownSeconds` |
| `PEDP_MAX_CONCURRENT_RUNS` | `1` | Maximum concurrent active performance runs across the execution queue |
| `PEDP_MAX_STAGES` | `12` | Maximum number of sequential stages in a single workload definition |
| `PEDP_MAX_WARMUP_SECONDS` | `600` | Maximum warm-up phase duration (10 minutes) |
| `PEDP_MAX_COOLDOWN_SECONDS` | `300` | Maximum cool-down phase duration (5 minutes) |
| `PEDP_MAX_THINK_TIME_MS` | `30000` | Maximum per-iteration think time (30 seconds) |
| `PEDP_MAX_PACING_MS` | `60000` | Maximum iteration pacing interval (60 seconds) |

---

## 3. Environment-Level Workload Policy Tightening

Each environment row in `perf_environments` carries `workload_policy_json` (configurable via `POST /api/apps`, `PUT /api/apps/:id`, and `POST /api/apps/:id/environments`), supporting:

```json
{
  "maxVus": 25,
  "maxRps": 40,
  "maxTestDurationSeconds": 180,
  "maxStages": 4,
  "allowedPatterns": ["smoke", "load"]
}
```

### Monotonic Tightening Invariant

`resolveEffectiveWorkloadPolicy()` intersects the platform ceiling with the environment policy using `Math.min(...)` for numeric bounds and set intersection for `allowedPatterns`.

- An environment **can tighten** limits (e.g., capping QA staging at `25` VUs and disallowing `stress` or `spike`).
- An environment **can never loosen** limits above platform caps (e.g., setting `maxVus: 500` when `PEDP_MAX_VUS=200` resolves strictly to `200`).

---

## 4. Complete Deterministic Validation Rule Matrix

| Category | Rule | Outcome on Violation |
|---|---|---|
| **Identity** | `name` must be 2–120 chars; `workloadId` (if provided) must match `^[a-zA-Z0-9_-]{3,64}$` | `400 ValidationError` |
| **Pattern** | Must be one of `smoke`, `load`, `stress`, `spike`, `endurance`, `custom` AND present in `effectivePolicy.allowedPatterns` | `400 ValidationError` |
| **Engine** | Must be in `EXECUTABLE_ENGINES` (`apache-jmeter-5.6.3` in P4.1; `k6` is rejected as not enabled) | `400 ValidationError` |
| **VU vs. RPS Conflict** | Cannot specify both `virtualUsers` and `targetRps`; VU workloads cannot specify `targetRps` or stage `targetRps`; RPS workloads cannot specify `virtualUsers` or stage `targetVus` | `400 ValidationError` |
| **VU Bounds** | `virtualUsers` and stage `targetVus` must be positive integers in `[1, effectivePolicy.maxVus]`; must not exceed `concurrencyLimit` if provided | `400 ValidationError` |
| **RPS Bounds** | `targetRps` and stage `targetRps` must be finite numbers in `(0, effectivePolicy.maxRps]` | `400 ValidationError` |
| **Duration Bounds** | `durationSeconds >= 1`; `rampUpSeconds >= 0`; `warmUpSeconds + durationSeconds + coolDownSeconds <= effectivePolicy.maxTestDurationSeconds` | `400 ValidationError` |
| **Stage Integrity** | `stages.length <= effectivePolicy.maxStages`; unique `stageId`; unique positive integer `executionOrder`; each stage `durationSeconds >= 1` and `rampUpSeconds <= durationSeconds`; if top-level `durationSeconds` is explicitly provided alongside `stages`, it must equal `SUM(stage.durationSeconds)` | `400 ValidationError` |
| **Journey Safety** | Only `http_request`, `think_time`, `assertion` steps; relative `/` paths only; no inline `Authorization`/secret headers; no shell/script step types | `400 ValidationError` |
| **Target Authorization** | P1 `validateTargetUrl()` blocks unauthorized hosts, cloud metadata (`169.254.169.254`), link-local IPs, internal PEDP infra, and non-allowlisted private CIDRs before persistence or enqueue | `403 TargetNotAuthorized` |

---

## 5. Database-Level Defense-in-Depth Constraints

In addition to application-layer validation, PostgreSQL 16 enforces structural invariants directly in `004_perf_workload_domain.sql`:
- `CHECK` constraints on `pattern`, `load_model`, `stage_execution_mode`, positive VUs/RPS/durations, and `chk_perf_stage_single_target` (forbidding both `target_vus` and `target_rps` on any stage row).
- `UNIQUE (workload_key, version_number)` and partial unique index `uq_perf_workload_latest_active` guaranteeing single active latest version.
- `BEFORE UPDATE` immutability triggers (`trg_perf_workload_definitions_immutable`, `trg_perf_workload_stages_immutable`) preventing post-hoc tampering of workload or stage specs.
- `FOREIGN KEY (workload_definition_id) REFERENCES perf_workload_definitions(id) ON DELETE RESTRICT` on `perf_runs` preventing accidental deletion of referenced historical workload definitions.
