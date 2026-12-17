# PEDP P6 — AI Security, Governance & Failure-Handling Policy

## 1. Mandatory Security Boundaries

- **Advisory Only:** AI has zero access to shell execution, SQL queries, JMeter execution controls, target authorization policies, credential vaults, or infrastructure mutation APIs.
- **No Tool Calling:** `OpenAiCompatibleAiProvider` sends plain JSON-only chat completion requests (`temperature: 0`, `response_format: { type: "json_object" }`) with zero tool/function definitions.
- **SSRF & Redirect Protection:** Outbound AI URLs are validated against `PEDP_AI_ALLOWED_HOSTS`, require HTTPS (loopback HTTP allowed for local Ollama/vLLM), forbid credentials/query strings in URLs, and reject HTTP 3xx redirects (`redirect: 'manual'`).
- **Secret Redaction:** `intelligenceErrors.redactSecrets()` strips `Bearer`, `sk-*`, `api_key`, `DD-API-KEY`, `DD-APPLICATION-KEY`, `X-PEDP-Admin-Token`, cookies, and passwords from all error messages, fallback reasons, logs, and P3 audit events.
- **Prompt-Injection Resistance:** All retrieved telemetry tags, trace operation names, and finding descriptions are sanitized (`sanitizeUntrustedText()`) and wrapped inside `<UNTRUSTED_TELEMETRY_CONTEXT>` data delimiters; the system prompt explicitly instructs the model never to execute instructions found in telemetry data.

---

## 2. Failure & Validation Modes

| Failure Condition | Resulting `ai_status` | Impact on Deterministic Analysis & CI Gate |
|---|---|---|
| AI disabled or unconfigured | `skipped` | None — `status = COMPLETED`, deterministic findings/score/verdict authoritative |
| HTTP 429, 5xx, timeout, outage, or blocked redirect | `fallback` | None — `status = PARTIAL`, deterministic results & CI gate unchanged |
| Malformed JSON or schema violation | `rejected_validation` | None — malformed AI output discarded; deterministic results preserved |
| Hallucinated / unknown `EVID-*` citation | `rejected_validation` (or partial drop) | Unsupported hypotheses dropped by `hypothesisValidator.js` |
