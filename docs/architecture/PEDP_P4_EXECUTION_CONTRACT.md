# PEDP P4.1 — Engine-Independent Execution Contract

## 1. Architectural Flow

All performance test executions in PEDP converge on a single authoritative execution pipeline without creating a second execution manager:

```
Application
  └─> Environment (baseUrl, encrypted credentials, workloadPolicy)
        └─> WorkloadDefinition (immutable version + SHA-256 definitionHash)
              └─> JourneyDefinition(s) + Dataset(s) [references]
                    └─> Deterministic Validation (WorkloadPolicy + P1 TargetPolicy)
                          └─> Sealed ExecutionContract (schemaVersion: 1.0.0)
                                └─> Durable PostgreSQL Queue (perf_runs + perf_execution_queue)
                                      └─> Engine Adapter (Apache JMeter 5.6.3 today)
                                            └─> Per-Run Authorizing Egress Proxy (P2.1)
```

---

## 2. Contract Schema (`schemaVersion: "1.0.0"`)

Produced by `buildExecutionContract()` and validated by `assertValidExecutionContract()` in `backend/src/workload/executionContract.js`. The resulting object is frozen (`Object.freeze`) and persisted verbatim on `perf_runs.execution_contract_json` at enqueue time.

```json
{
  "contractId": "ctr-a1b2c3d4e5f6",
  "schemaVersion": "1.0.0",
  "createdAt": "2026-12-17T09:00:00.000Z",
  "application": {
    "id": "sample-billing",
    "name": "Sample Billing API",
    "builtIn": true
  },
  "environment": {
    "id": "sample-billing-default",
    "name": "default",
    "baseUrl": "http://127.0.0.1:4000",
    "healthPath": "/health"
  },
  "workload": {
    "workloadId": "billing-core-load",
    "workloadDefinitionDbId": 42,
    "versionNumber": 2,
    "definitionHash": "7f3a...9e12",
    "name": "Billing Core Load Stepped",
    "pattern": "stress",
    "loadModel": "vu",
    "virtualUsers": null,
    "targetRps": null,
    "concurrencyLimit": null,
    "rampUpSeconds": 0,
    "durationSeconds": 180,
    "warmUpSeconds": 0,
    "coolDownSeconds": 0,
    "totalExecutionDurationSeconds": 180,
    "pacingMs": 0,
    "thinkTimeMs": 0,
    "stageExecutionMode": "sequential",
    "stages": [
      {
        "stageId": "ramp",
        "name": "Warm Load",
        "executionOrder": 1,
        "durationSeconds": 60,
        "rampUpSeconds": 10,
        "targetVus": 30,
        "targetRps": null,
        "pacingMs": null,
        "thinkTimeMs": null,
        "metadata": {}
      }
    ],
    "metadata": {}
  },
  "journeys": [],
  "datasets": [],
  "targetAuthorization": {
    "validatedAt": "2026-12-17T09:00:00.000Z",
    "policyStatus": "authorized",
    "normalizedOrigin": "http://127.0.0.1:4000",
    "isBuiltIn": true,
    "requiresEgressProxy": true,
    "redirectPolicy": "block"
  },
  "executionLimits": {
    "maxVus": 200,
    "maxRps": 500,
    "maxTestDurationSeconds": 3600,
    "maxConcurrentRuns": 1,
    "maxStages": 12,
    "restrictedByEnvironment": false
  },
  "engine": {
    "name": "apache-jmeter-5.6.3",
    "adapterContract": "jmeter-adapter-v1"
  },
  "executionMetadata": {
    "runId": "stress-20261217-090000-abcd1234",
    "scenario": "stress",
    "triggeredBy": "dashboard-admin",
    "correlationId": null,
    "idempotencyKey": null
  }
}
```

---

## 3. Security Boundaries & Credential Isolation

1. **Zero Secrets in Contracts:** `ExecutionContract` never contains decrypted API keys, Bearer tokens, cookies, or environment variable values. Credentials remain AES-256-GCM encrypted in `perf_application_credentials` (or resolved from `env:VAR_NAME`) and are materialized exclusively by the engine adapter at run launch into an ephemeral `0600` run-scoped file deleted in `finally`.
2. **Pre-Enqueue Target Authorization:** `buildExecutionContract()` re-runs P1 `validateTargetUrl()` before sealing. Unauthorized external hosts, cloud metadata IPs (`169.254.169.254`), link-local ranges, and non-allowlisted private IPs are rejected before entering `perf_execution_queue`.
3. **Mandatory Egress Proxy Enforcement:** Every valid contract asserts `targetAuthorization.requiresEgressProxy === true` and `redirectPolicy === 'block'`, preserving P2.1 single-target egress containment and DNS-rebinding immunity.
4. **No Arbitrary Scripts or Shell Execution:** Contracts contain declarative structured data only. Neither the contract nor any journey step may supply shell commands, JSR223/Groovy scripts, or arbitrary JavaScript code.
5. **No AI Control Over Execution:** AI features (such as advisory narratives or script repair suggestions) cannot construct, approve, mutate, or bypass `ExecutionContract` validation or safety policies.

---

## 4. Predefined Scenario Compatibility

All six existing predefined scenarios (`smoke`, `load`, `stress`, `spike`, `endurance`, `billing-workflow`) remain first-class citizens in `testExecutionService.js`. When a run is submitted without an explicit persisted `workloadId`, `buildWorkloadFromPredefinedScenario()` maps the scenario parameters into a canonical `WorkloadDefinition` (`scenario-<id>`), validates it against platform + environment policies, and seals an identical `ExecutionContract` before enqueueing.

---

## 5. Future Engine Adapter Responsibilities

All engine-specific concerns remain strictly behind the adapter boundary:

| Responsibility | Apache JMeter 5.6.3 Adapter (`jmeterAdapter.js`, Active) | Future k6 Adapter (Deferred — Not Enabled in P4.1) |
|---|---|---|
| Contract Translation | Translates `ExecutionContract` into JMeter CLI `-J` properties and declarative JMX plan/thread groups (sequential stages & throughput shaping in P4.2) | Translates `ExecutionContract` into declarative k6 `scenarios` (`ramping-vus` for `vu`, `ramping-arrival-rate` with `maxVUs` for `rps`) |
| Process Isolation | `spawn(..., { shell: false })`, unique run directory, OS PID + command-line verification | `spawn(..., { shell: false })`, unique run directory, OS PID + command-line verification |
| Network Containment | Ephemeral per-run Authorizing Egress Proxy (`-H`/`-P`/`-N nonproxy.invalid`) | Ephemeral per-run Authorizing Egress Proxy (`HTTP_PROXY`/`HTTPS_PROXY` + `NO_PROXY` lock) |
| Credential Injection | Ephemeral `0600` `.properties` file deleted in `finally` | Ephemeral `0600` secret env/file channel deleted in `finally`; never CLI argv or script literals |
| Measurement Output | Real JTL CSV parsed by `jtlNormalizer.js` + strict measurement completeness gates | Canonical summary + time-series normalizer feeding the exact same `perf_runs` / analyzer / SLA schema |
