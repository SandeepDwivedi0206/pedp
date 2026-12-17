# PEDP P6 — Performance Intelligence Configuration & Retention Guide

## 1. Environment Variables

Configure P6 behavior via `.env` (see `.env.example`):

| Variable | Default | Description |
|---|---|---|
| `PEDP_INTEL_AUTO_ANALYZE` | `true` | Automatically runs non-blocking deterministic analysis when a JMeter run finishes `COMPLETED` |
| `PEDP_INTEL_AI_ENABLED` | `false` | Enables optional evidence-grounded AI RCA after deterministic analysis |
| `PEDP_AI_PROVIDER` | `openai_compatible` | Registered AI provider adapter (`openai_compatible`) |
| `PEDP_AI_BASE_URL` | *(empty)* | HTTPS base URL (or localhost for Ollama/vLLM) of the OpenAI-compatible API |
| `PEDP_AI_MODEL` | *(empty)* | Model identifier passed to `/chat/completions` |
| `PEDP_AI_API_KEY` | *(empty)* | Optional Bearer secret (never persisted in plaintext or returned via API) |
| `PEDP_AI_TIMEOUT_MS` | `20000` | Per-request timeout for AI completion calls |
| `PEDP_AI_MAX_TOKENS` | `1400` | Max completion tokens |
| `PEDP_AI_ALLOWED_HOSTS` | `api.openai.com,api.groq.com,api.anthropic.com,localhost,127.0.0.1` | Outbound SSRF allowlist for AI endpoints |
| `PEDP_INTEL_RETENTION_DAYS` | `90` | Retention period for `perf_analysis_runs` (baseline-referenced runs are strictly protected) |
| `PEDP_INTEL_AI_CONTEXT_RETENTION_DAYS` | `30` | Scrubs `sanitized_context_json` after N days while retaining findings/scores |
| `PEDP_INTEL_BASELINE_TOLERANCE_PCT` | `10` | Default baseline latency/throughput regression tolerance (%) |
| `PEDP_INTEL_ERROR_TOLERANCE_PTS` | `0.5` | Default baseline error-rate regression tolerance (percentage points) |

---

## 2. Retention & Baseline Protection

`backend/src/persistence/retentionService.js` protects all intelligence analyses whose `run_id` belongs to an active run or a baseline in `perf_baselines`. Expired unreferenced analyses are purged cleanly after `PEDP_INTEL_RETENTION_DAYS`, and AI context blobs are scrubbed independently after `PEDP_INTEL_AI_CONTEXT_RETENTION_DAYS`.
