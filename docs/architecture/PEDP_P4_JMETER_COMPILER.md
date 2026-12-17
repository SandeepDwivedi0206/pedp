# PEDP P4.2 — JMeter Workload Compiler Architecture

## 1. Purpose & Execution Flow

The JMeter Workload Compiler (`backend/src/workload/compiler/`) translates an engine-independent, sealed P4.1 `ExecutionContract` (combined with an immutable journey version and optional verified CSV dataset) into a validated Apache JMeter 5.6.3 `.jmx` test plan.

The single authoritative execution pipeline is strictly preserved:

```text
ExecutionContract
  -> JMeter Workload Compiler (backend/src/workload/compiler/)
  -> Post-Compilation XML & Security Validator
  -> Durable Queue (perf_runs / testExecutionService.js)
  -> Existing JMeter Adapter (backend/src/execution/jmeterAdapter.js)
  -> P2.1 Authorizing Egress Proxy (SSRF, DNS pinning, redirect blocking)
  -> Apache JMeter 5.6.3 Process (spawn shell: false)
  -> JTL Normalizer & HTML Dashboard Generator
```

No second execution manager or alternate JMeter launcher is introduced.

---

## 2. Module Structure (`backend/src/workload/compiler/`)

| File | Responsibility |
|---|---|
| `jmeterWorkloadCompiler.js` | Top-level orchestrator (`compileExecutionContractToJmx`): validates contract + journey + dataset, coordinates dataset/journey/stage compilers, assembles `<jmeterTestPlan>`, runs post-compilation validation, and returns `{ jmxXml, jmxSha256, diagnostics }` |
| `jmeterStageCompiler.js` | Translates VU-driven and RPS-driven workloads, sequential stages, warm-up, and cool-down into ordered JMeter `ThreadGroup` elements with exact `ThreadGroup.delay` offsets, `ConstantThroughputTimer` (for RPS), and `ConstantTimer` (for think time) |
| `jmeterJourneyCompiler.js` | Translates ordered journey steps into `HTTPSamplerProxy`, `HeaderManager`, `ResponseAssertion`, `JSONPathAssertion`, `JSONPostProcessor`, `RegexExtractor`, required-correlation failure guards, and `TestAction` think times |
| `jmeterDatasetCompiler.js` | Translates verified CSV datasets into JMeter `CSVDataSet` components (`shareMode.all` / `shareMode.thread`, `recycle`, `stopThread`) and generates run-scoped Fisher-Yates shuffled copies for `random` allocation mode |
| `jmeterCompilationValidator.js` | Safe XML escaping (`escapeXml`), template conversion (`{{var}}` -> `${var}`), pre-compilation contract validation, and post-compilation XML/security verification |

---

## 3. Load Models & Stage Compilation

### VU-Driven Workloads (`loadModel: "vu"`)
- Compiles each stage (plus optional `warmUpSec` and `coolDownSec` phases) into a scheduled `ThreadGroup` (`ThreadGroup.scheduler=true`, `ThreadGroup.duration`, `ThreadGroup.delay`, `ThreadGroup.num_threads`, `ThreadGroup.ramp_time`).
- Applies workload-level `thinkTimeMs` via `ConstantTimer` and step-level `think_time` steps via `TestAction`.
- Sequential stages run in exact `executionOrder` with cumulative `delay` offsets equal to the sum of prior stage durations.

### RPS-Driven Workloads (`loadModel: "rps"`)
- Compiles target RPS using JMeter's `ConstantThroughputTimer` (`calcMode=2` — all active threads in current thread group, `throughput = targetRps * 60` requests/minute) paired with a bounded thread pool (`concurrencyLimit` or safe derived concurrency capped by `effectivePolicy.maxVus`).
- **Configured vs. Achieved Throughput Distinction:** The compiler explicitly records `targetRps` as a *configured pacing target*. Actual achieved throughput depends on target system latency and concurrency limits and is reported strictly from measured JTL samples after execution.

---

## 4. Security & Safety Guarantees

1. **Zero Unescaped XML Concatenation:** Every user-supplied identifier, path, query key/value, header name/value, payload, assertion expression, and extractor expression passes through `escapeXml()` (`&`, `<`, `>`, `"`, `'`).
2. **Zero Plaintext Credentials in JMX:** Static target authentication headers are referenced exclusively via JMeter properties (`${__P(PEDP_CUSTOM_HEADER_N)}`), supplied at runtime through a `0600` temporary properties file that `jmeterAdapter.js` deletes in its `finally` block.
3. **Zero Redirect Following:** Every compiled `HTTPSamplerProxy` hardcodes `HTTPSampler.follow_redirects=false` and `HTTPSampler.auto_redirects=false`, backed by the P2.1 Authorizing Egress Proxy which independently rejects unauthorized redirects, metadata IPs, private network escapes, and DNS rebinding.
4. **Post-Compilation Security Gate (`validateCompiledJmxXml`):** Before any JMX is persisted to a temp run directory or launched, the validator inspects the final XML and **rejects**:
   - Any scripting/process sampler (`JSR223`, `BeanShell`, `BSF`, `OSProcessSampler`)
   - Any embedded plaintext `Bearer ` token or `Basic ` credential
   - Any `follow_redirects">true` or `auto_redirects">true`
   - Any unbalanced XML container tags (`<jmeterTestPlan>`, `<hashTree>`, `<TestPlan>`, `<ThreadGroup>`, `<HTTPSamplerProxy>`)
5. **Fail-Closed Pre-Enqueue Compilation:** `testExecutionService.js` compiles and validates the JMX **before** enqueueing the run in `perf_runs`. A compilation or validation failure returns HTTP `400` and never creates a partial or running execution.

---

## 5. Known Compiler Limitations (P4.2)

- **Engine:** Compiles to Apache JMeter 5.6.3 `.jmx` only (`k6` remains non-executable in P4.2).
- **RPS Pacing Precision:** Standard JMeter `ConstantThroughputTimer` provides smooth per-minute pacing without requiring third-party JMeter plugins (`ThroughputShapingTimer` is not required). Very short sub-second bursts may show minor JVM warm-up variance.
- **Extractors:** Supports JSONPath and HTTP response header extraction. XPath, HTML/CSS selectors, and arbitrary Groovy/JS post-processors are intentionally excluded in P4.2.
- **Dataset Exhaustion `stop_test`:** Mapped via `CSVDataSet` `recycle=false` and `stopThread=true` so exhausted threads terminate cleanly without recycling rows; hard-aborting sibling threads in unrelated stages is not forced.
