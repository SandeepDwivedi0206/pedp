# PEDP — P2.1 Network Security, Process Lifecycle, and Measurement Integrity Verification

**Repository:** `SandeepDwivedi0206/pedp`  
**Branch:** `feature/pedp-jmeter-execution-integrity`  
**Phase:** P2.1 (JMeter Network Security & Process Recovery Verification — pre-P3)  
**Verification Date:** December 17, 2026  

---

## 1. Executive Summary

Prior to P2.1, PEDP validated target URLs and pinned DNS resolutions inside Node.js (`backend/src/security/targetPolicy.js`) before launching Apache JMeter, but Apache JMeter runs inside an independent JVM process using Apache `HttpClient4` and Java's `InetAddress` resolver. That created a real **Time-of-Check to Time-of-Use (TOCTOU)** security gap:

1. **DNS Rebinding Gap:** A hostname returning an authorized IP during Node.js pre-flight validation could rebind (`TTL=0`) to a cloud metadata endpoint (`169.254.169.254`), unauthorized loopback (`127.0.0.1`), or unauthorized RFC1918 subnet (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`) when JMeter opened its own sockets.
2. **JMeter Egress Gap:** Nothing at the network/proxy layer prevented JMeter's JVM from connecting to out-of-scope hosts, internal Docker services (`postgres:5432`, `redis:6379`, `datadog-agent:8126`), unauthorized ports, or redirect targets.
3. **Process Lifecycle & Cleanup Gaps:** Backend graceful shutdown (`SIGTERM`/`SIGINT`) did not explicitly terminate active JMeter child processes, Windows cancellation needed process-tree cleanup (`taskkill /T /F`), and there was no PID marker for orphaned JMeter process detection.
4. **Measurement Integrity Gaps:** Edge cases such as a tripped JMeter Safety Threshold Guard (which stops JMeter cleanly with exit code `0`), a truncated JTL tail line, a header-only zero-request JTL, or an incomplete/corrupt HTML Dashboard report (`statistics.json` missing/corrupt) could previously result in a misleading `COMPLETED` run.

**P2.1 Resolution:**
- Introduced an ephemeral, per-run **Authorizing Egress Proxy** (`backend/src/execution/egressProxy.js`) bound strictly to `127.0.0.1:0`. Every JMeter run routes all HTTP and HTTPS (`CONNECT`) traffic through this proxy (`-H 127.0.0.1 -P <port> -N nonproxy.invalid` plus JVM `-Dhttp.proxyHost`/`-Dhttps.proxyHost`/`-Dhttp.nonProxyHosts=nonproxy.invalid` properties).
- For **every** HTTP request and **every** HTTPS `CONNECT` tunnel, the proxy enforces single-target run scope, re-runs P1 `resolveAndAuthorizeTarget()`, pins the upstream TCP socket directly to the validated IP (`auth.pinnedIp`), and rejects HTTP `3xx` redirects at the proxy layer (`403 RedirectBlockedByPolicy`).
- Hardened process lifecycle cleanup across Windows and POSIX, wired backend graceful shutdown (`cleanupActiveRunsOnShutdown()`), added `.pedp-pid-<runId>.json` active PID markers + `detectOrphanedProcesses()`, and enforced strict terminal-state gating across all 7 measurement integrity failure modes.
- Verified with **125/125 passing automated tests**, including **3 live Apache JMeter 5.6.3 JVM integration tests** proving that real JMeter traffic traverses the egress proxy, redirect-to-metadata SSRF is blocked at the proxy layer, and live JMeter JVMs terminate cleanly with zero orphans or leftover credentials.

> **Explicit Scope Boundary:** Durable restart recovery (reconciling/recovering interrupted runs across abrupt `SIGKILL` backend crashes via PostgreSQL durable state) is **not** claimed complete here — durable recovery belongs to **P3**.

---

## 2. Threat Scenarios Analyzed

| ID | Threat Scenario | Attack Vector / Failure Mode | Impact if Unmitigated |
|----|-----------------|------------------------------|-----------------------|
| **T-01** | **TTL=0 DNS Rebinding (HTTP & HTTPS)** | Attacker registers an allowlisted hostname whose DNS resolves to an authorized IP during Node.js pre-flight, then resolves to `169.254.169.254` or `10.99.5.10` when JMeter connects. | Cloud IAM credential theft (IMDSv1/v2) or unauthorized lateral movement into private subnets. |
| **T-02** | **IPv4-Mapped IPv6 Metadata Bypass** | Target DNS returns `::ffff:169.254.169.254` or `fe80::1` to evade naive IPv4 string filters. | Cloud metadata or link-local exposure. |
| **T-03** | **HTTP `3xx` Redirect SSRF** | Authorized target endpoint returns `302 Location: http://169.254.169.254/latest/meta-data/` or redirects to internal Docker services. | JMeter follows redirect into unauthorized internal/metadata endpoint. |
| **T-04** | **Unauthorized Network Egress (Loopback / RFC1918 / Docker Infra)** | JMeter attempts to connect to `postgres:5432`, `redis:6379`, `datadog-agent:8126`, unauthorized `127.0.0.1:<port>`, or unauthorized RFC1918 IPs (`10.x`, `172.16.x`, `192.168.x`). | Credential probing, DoS against PEDP's own DB/cache, or internal service reconnaissance. |
| **T-05** | **Unauthorized Ports & Non-HTTP Protocols** | JMeter attempts connections to SSH (`:22`), PostgreSQL (`:5432`), Redis (`:6379`), or non-HTTP(S) schemes (`ftp://`, `file://`). | Protocol smuggling or load-testing non-HTTP infrastructure. |
| **T-06** | **Backend Termination While JMeter Runs** | Backend receives `SIGTERM`/`SIGINT` (or crashes) mid-run, leaving JMeter JVM running with `.pedp-secrets-*.properties` on disk and an open proxy socket. | Orphaned load generator continuing traffic indefinitely; temporary secrets left on disk. |
| **T-07** | **Concurrent Execution Race Condition** | Multiple simultaneous `POST /api/tests/runs` requests arrive within the same millisecond. | Overlapping JMeter processes corrupting performance measurements and exhausting host CPU/RAM. |
| **T-08** | **Misleading Successful Run (Measurement Integrity)** | JMeter exits `0` with an empty/0-request JTL, missing JTL, truncated tail row, malformed CSV, tripped `[PEDP-SAFETY-GUARD]`, or incomplete/corrupt HTML Dashboard (`statistics.json` missing/corrupt). | Dashboard, API, and CI gates report a false `COMPLETED` / passing performance run. |

---

## 3. Existing Protection & P2.1 Architecture

### 3.1 Protection Before P2.1 (P1 + P2 Baseline)
- **P1 (`backend/src/security/targetPolicy.js`):** Default-deny host allowlist (`PEDP_ALLOWED_TARGET_HOSTS`), controlled private QA/staging CIDR allowlisting (`PEDP_ALLOWED_PRIVATE_CIDRS` / `PEDP_ALLOW_PRIVATE_TARGETS`), hard-blocked cloud metadata/link-local/IPv4-mapped IPv6 ranges (cannot be allowlisted), internal PEDP infrastructure host & port blocks, and DNS-pinned `authorizedFetch()` for Node.js connection tests.
- **P1 (`backend/src/services/appConfigService.js`):** AES-256-GCM encryption at rest (`0o600`), API redaction (`"[REDACTED]"`), and `env:VAR_NAME` indirection.
- **P2 (`backend/src/execution/jmeterAdapter.js`):** `shell: false` execution, allowlisted scenario JMX files, ephemeral `0o600` `.properties` files (zero secrets in `argv` or JMX XML), `follow_redirects=false` / `auto_redirects=false` in generated custom JMX plans, and non-root `USER node` in `jmeter/Dockerfile`.

### 3.2 How JMeter Resolves Hostnames & How P2.1 Closes the Gap

By default, Apache JMeter's `HTTPClient4` sampler calls Java's `InetAddress.getAllByName(host)` directly from the JVM, bypassing Node.js's DNS validation and socket pinning entirely.

In **P2.1**, `jmeterAdapter.js` starts an ephemeral per-run **Authorizing Egress Proxy** (`startAuthorizingEgressProxy()`) on `127.0.0.1:0` before spawning JMeter and configures JMeter via three redundant layers:
1. **JMeter CLI flags:** `-H 127.0.0.1 -P <ephemeralPort> -N nonproxy.invalid`
2. **JMeter run properties (`.pedp-run-<runId>.properties`):** `http.proxyHost`, `http.proxyPort`, `https.proxyHost`, `https.proxyPort`, `http.nonProxyHosts=nonproxy.invalid`
3. **JVM system properties (`JVM_ARGS` / direct Windows `java` args):** `-Dhttp.proxyHost=127.0.0.1 -Dhttp.proxyPort=<port> -Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort=<port> -Dhttp.nonProxyHosts=nonproxy.invalid`

> **Empirical Finding with Real Apache JMeter 5.6.3:** Passing `-N ""` (empty string) causes Apache JMeter's Avalon Excalibur `CLArgsParser` to fail with exit code `1` (`An error occurred: Unknown arg`). Using the RFC 2606 reserved sentinel `nonproxy.invalid` passes CLI validation cleanly while ensuring that **no real hostname, loopback address, or private IP** bypasses the egress proxy.

```text
+--------------------------+        HTTP / CONNECT        +----------------------------------------+
|  Apache JMeter 5.6.3 JVM | ---------------------------> |  PEDP Authorizing Egress Proxy         |
|  -H 127.0.0.1 -P <port>  |   (All traffic forced to     |  (127.0.0.1:0, ephemeral per run)      |
|  -N nonproxy.invalid     |    local loopback proxy)     |                                        |
+--------------------------+                              |  1. Single-target scope check          |
                                                          |     (exact protocol + host + port)     |
                                                          |  2. Re-run P1 resolveAndAuthorizeTarget|
                                                          |     on EVERY HTTP req & CONNECT tunnel |
                                                          |  3. Open socket pinned to auth.pinnedIp|
                                                          |     (defeats TTL=0 DNS rebinding)      |
                                                          |  4. Reject 3xx redirects (403)         |
                                                          |  5. Record egressSecurity audit stats  |
                                                          +-------------------+--------------------+
                                                                              |
                                                            Pinned TCP socket | (auth.pinnedIp)
                                                                              v
                                                          +----------------------------------------+
                                                          |  Authorized Target (e.g. QA/Staging    |
                                                          |  private CIDR or built-in sample app)  |
                                                          +----------------------------------------+
```

**Preservation of Authorized QA/Staging Private Targets:**  
Because the egress proxy invokes the exact same P1 `resolveAndAuthorizeTarget()` policy (respecting `PEDP_ALLOWED_TARGET_HOSTS`, `PEDP_ALLOWED_PRIVATE_CIDRS`, `PEDP_ALLOW_PRIVATE_TARGETS`, and built-in `sample-billing`), legitimate authorized private QA/staging targets continue to work seamlessly while unauthorized private subnets and cloud metadata remain strictly blocked.

---

## 4. Source Code Changes Made in P2.1

| File | Type | Summary of Changes |
|------|------|--------------------|
| `backend/src/execution/egressProxy.js` | **Created** | Ephemeral per-run Authorizing Egress Proxy (`127.0.0.1:0`). Enforces single-target scope (`TargetScopeViolation`), per-request and per-`CONNECT` P1 DNS/IP authorization, IP-pinned upstream sockets (`lookup` callback for HTTP; `net.connect({ host: auth.pinnedIp, port, family })` for `CONNECT`), HTTP `3xx` redirect blocking (`403 RedirectBlockedByPolicy`), socket tracking + teardown on `close()`, and `egressSecurity` audit counters. |
| `backend/src/execution/jmeterAdapter.js` | **Modified** | Starts/stops `startAuthorizingEgressProxy()` per run; configures JMeter CLI (`-H`, `-P`, `-N nonproxy.invalid`), run properties, and JVM proxy flags; writes `.pedp-pid-<runId>.json` active PID markers; exports `detectOrphanedProcesses()`; adds Windows process-tree kill (`taskkill /PID <pid> /T /F`, `shell: false`) alongside POSIX process-group kill (`-child.pid`); adds synchronous `process.once('exit')` emergency cleanup and `forceShutdown()`. |
| `backend/src/services/testExecutionService.js` | **Modified** | Added `detectSafetyGuardTripped(logPath)` (`[PEDP-SAFETY-GUARD]` detection even on exit `0`) and `validateHtmlReportDir(htmlReportDir)` (requires non-empty `index.html` AND valid JSON `statistics.json` with `Total`/`TOTAL`); tightened terminal gating so all 7 measurement failure modes transition to `FAILED` (never `COMPLETED`); persisted `egressSecurity`, `safetyGuardTripped`, and `safetyGuardReason` in `run-metadata.json`; added `cleanupActiveRunsOnShutdown()`. |
| `backend/src/server.js` | **Modified** | Wired `await testExecutionService.cleanupActiveRunsOnShutdown()` into `SIGTERM` / `SIGINT` graceful shutdown so active JMeter children, ephemeral proxies, and temp credentials are cleaned up before exit. |
| `backend/tests/unit/p2-1-network-and-recovery.test.js` | **Created** | Comprehensive P2.1 unit/verification suite covering DNS rebinding (HTTP & `CONNECT`), cloud metadata/loopback/RFC1918/Docker infra/port egress blocks, redirect blocking, backend shutdown cleanup, orphan PID detection, 5x concurrent run race lock, and all 7 measurement integrity failure modes. |
| `backend/tests/integration/jmeter-real-execution.test.js` | **Modified** | Added empirical assertions on real Apache JMeter 5.6.3 runs: `egressSecurity.enforced === true` and `totalForwarded >= 1`, real JMeter redirect-to-metadata blocking (`RedirectBlockedByPolicy`), and live real JMeter JVM cancellation with zero orphaned processes or leftover `.pedp-*` files. |
| `backend/tests/unit/jmeter-execution-integrity.test.js` | **Modified** | Updated happy-path JMeter spawn mocks to emit `html-report/statistics.json` alongside `index.html` to satisfy strict HTML report completeness validation. |

---

## 5. Verification Evidence

### 5.1 DNS Rebinding Protection
- **Simulated TTL=0 DNS Rebinding (`p2-1-network-and-recovery.test.js`):**
  - Configured `PEDP_ALLOWED_TARGET_HOSTS=rebind.qa.internal` and `PEDP_ALLOWED_PRIVATE_CIDRS=127.0.0.1/32`.
  - **Request 1 (Authorized QA IP `127.0.0.1`):** Returned `200 OK`, forwarded through DNS-pinned socket (`upstreamHits === 1`, `totalForwarded === 1`).
  - **Request 2 (DNS rebinds mid-run to `169.254.169.254`):** Blocked at proxy with `403 TargetBlockedByPolicy`; zero upstream packets sent.
  - **Request 3 (DNS rebinds mid-run to unauthorized RFC1918 `10.99.5.10`):** Blocked at proxy with `403 PrivateTargetNotAuthorized`.
  - **Request 4 (DNS rebinds mid-run to IPv4-mapped IPv6 `::ffff:169.254.169.254`):** Blocked at proxy with `403 TargetBlockedByPolicy`.
  - **HTTPS `CONNECT staging.qa.internal:443` resolving to `169.254.169.254`:** Rejected with `HTTP/1.1 403 Forbidden` before any upstream TCP socket is opened.
- **Real Apache JMeter 5.6.3 Empirical Verification (`jmeter-real-execution.test.js`):**
  - Verified live JMeter HTTP traffic actually traversed the proxy (`run.egressSecurity.enforced === true` and `run.egressSecurity.totalForwarded >= 1`) while preserving authorized `127.0.0.1/32` target testing.

### 5.2 Network Egress Controls
Verified via both HTTP proxy requests and HTTPS `CONNECT` tunnels that JMeter is blocked (`403`) from reaching:
- **Cloud metadata endpoints:** `http://169.254.169.254/latest/meta-data/`, `http://metadata.google.internal/computeMetadata/v1/`, `CONNECT 169.254.169.254:443`, and HTTP `302` redirect to `http://169.254.169.254/latest/meta-data/` (verified both in unit tests and against **real Apache JMeter 5.6.3**, recording `RedirectBlockedByPolicy`).
- **Unauthorized loopback:** `http://127.0.0.1:9999/admin`, `http://[::1]:8080/secret`, `CONNECT 127.0.0.1:3001`.
- **Unauthorized RFC1918:** `http://10.0.0.1:8080/internal`, `http://172.16.0.10:8080/internal`, `http://192.168.1.50:8080/internal`, `CONNECT 10.0.0.1:443`.
- **Internal Docker infrastructure:** `http://postgres:5432/`, `http://redis:6379/`, `http://datadog-agent:8126/v0.4/traces`, `CONNECT postgres:5432`, `CONNECT redis:6379`.
- **Unauthorized ports & protocols:** `http://staging.qa.internal:5432/` (`403 TargetScopeViolation`), non-HTTP(S) schemes rejected by P1 policy (`400`/`403`).

### 5.3 Process Lifecycle
- **Backend termination while JMeter is running (`p2-1-network-and-recovery.test.js`):** Invoked `testExecutionService.cleanupActiveRunsOnShutdown()` mid-run → active child received termination signal, ephemeral egress proxy closed (subsequent TCP connection to proxy port failed with `ECONNREFUSED`), all `.pedp-secrets-*`, `.pedp-run-*`, `.pedp-pid-*`, and `.pedp-custom-plan-*` files were deleted, and active lock was released.
- **Live real Apache JMeter 5.6.3 cancellation (`jmeter-real-execution.test.js`):** Launched a 25-second real JMeter JVM, waited 1.5s for live JVM execution + secret file creation, invoked `POST /api/tests/runs/:runId/stop` → JVM terminated cleanly within ~1.7s, run transitioned to `CANCELLED`, `0` leftover `.pedp-*` files remained, and `detectOrphanedProcesses()` reported `0` live orphans.
- **Windows and Linux process cleanup:** POSIX uses `detached: true` + `process.kill(-child.pid, signal)` process-group signaling; Windows launches `java.exe -jar ApacheJMeter.jar` directly (avoiding `.bat` wrapper PID mismatch) and escalates to `taskkill /PID <pid> /T /F` (`shell: false`) on `SIGKILL`.
- **Orphaned process detection (`detectOrphanedProcesses()`):** Verified scanning `.pedp-pid-<runId>.json` markers accurately separates live orphaned PIDs (`orphans`) from dead stale markers (`staleMarkers`).
- **Concurrent execution requests:** Fired 5 simultaneous `Promise.all` `POST /api/tests/runs` requests → **exactly 1** returned `202 Accepted` and **4** returned `409 Conflict` (`RunAlreadyActive`).

### 5.4 Measurement Integrity (All 7 Failure Modes Verified)
Every failure mode below was verified to transition to **`FAILED`** (never misleadingly `COMPLETED`):

| Failure Condition | Observed Terminal State | Diagnostic Error / Metadata |
|-------------------|-------------------------|-----------------------------|
| **Empty JTL (0 bytes)** | `FAILED` | `JMeter produced an empty JTL file` |
| **Zero-request / Header-only JTL** | `FAILED` | `JMeter produced a JTL with 0 measured HTTP requests` |
| **Missing JTL** | `FAILED` | `JMeter finished without producing a results.jtl artifact` |
| **Truncated JTL (partial last row)** | `FAILED` | `JMeter JTL artifact is truncated or malformed (...)`; preserves partial `summary` & `dataQuality.partial: true` |
| **Malformed CSV** | `FAILED` | `JMeter produced a malformed JTL artifact: ...` |
| **Non-zero JMeter exit** | `FAILED` | `JMeter exited with non-zero code <N>` |
| **Failed Safety Threshold Guard (exit `0`)** | `FAILED` | `JMeter Safety Threshold Guard aborted the run: ...`; sets `safetyGuardTripped: true` & preserves measured `summary` |
| **Incomplete / Corrupt HTML report** | `FAILED` | `JMeter HTML dashboard report is incomplete or invalid (...)`; sets `hasHtmlReport: false` & preserves measured `summary` |

---

## 6. Regression Test Results

All P1, P2, P2.1, real Apache JMeter 5.6.3, JMeter framework, and analysis suites were executed without weakening any security controls:

| Test Suite | Command | Result |
|------------|---------|--------|
| **Backend Unit Suite (P1 + P2 + P2.1 + Sprints 1–6)** | `npm --prefix backend test` | **70 / 70 PASS** (0 fail) |
| **Real Apache JMeter 5.6.3 Integration Suite** | `node --test backend/tests/integration/jmeter-real-execution.test.js` | **3 / 3 PASS** (0 fail) |
| **JMeter Framework & Plans Suite** | `node --test jmeter/scripts/test-jmeter-framework.js` | **4 / 4 PASS** (0 fail) |
| **Analysis & Executive Reporting Suite** | `node analysis/test-analysis.js` | **10 / 10 PASS** (0 fail) |
| **CI Performance Gate Suite** | `node analysis/test-ci-gate.js` | **10 / 10 PASS** (0 fail) |
| **Executive Narrative Suite** | `node analysis/test-narrative.js` | **14 / 14 PASS** (0 fail) |
| **Script-Repair Agent Suite** | `node analysis/test-repair-agent.js` | **14 / 14 PASS** (0 fail) |
| **TOTAL** | — | **125 / 125 PASS (0 FAIL)** |

---

## 7. Remaining Limitations & Next-Phase Boundaries

To avoid overstating guarantees, the following limitations remain explicitly documented:

1. **Application-Layer Proxy vs. Kernel/Network-Layer Firewalling:**  
   The Authorizing Egress Proxy enforces DNS pinning, scope, and IP restrictions for all standard JMeter HTTP/HTTPS samplers and JVM system-proxy clients. Because PEDP only executes allowlisted JMX plans and safe generated custom HTTP plans (no arbitrary user-uploaded JMX or JSR223 Groovy scripts), JMeter will not bypass `-H`/`-P`. However, in hardened production/Docker deployments, **defense-in-depth OS/container egress rules** (e.g., Kubernetes `NetworkPolicy` / Docker egress firewall blocking `169.254.169.254/32` and internal DB/cache ports at Layer 3/4) should still be applied alongside the PEDP egress proxy.
2. **HTTPS `CONNECT` Tunnel Inspection:**  
   For HTTPS targets, the egress proxy authorizes the `CONNECT host:port` authority, re-resolves DNS, pins the TCP socket to `auth.pinnedIp`, and enforces target scope — completely preventing DNS rebinding and unauthorized IP/port tunneling — without performing TLS MITM decryption. Consequently, HTTP `3xx` redirects inside an encrypted HTTPS response are prevented by JMeter's `follow_redirects=false` / `auto_redirects=false` sampler configuration (and verified by Node.js `authorizedFetch()` during pre-flight), whereas plaintext HTTP redirects are additionally intercepted and blocked directly by the egress proxy.
3. **Abrupt `SIGKILL` / Power-Loss Durable Recovery (Reserved for P3):**  
   While graceful `SIGTERM`/`SIGINT` shutdown (`cleanupActiveRunsOnShutdown()`), synchronous `process.once('exit')` emergency cleanup, and `.pedp-pid-*.json` orphan detection (`detectOrphanedProcesses()`) are implemented and verified in P2.1, **full durable crash/restart recovery** (reconciling interrupted runs in PostgreSQL, automatically reclaiming orphaned workers on startup, and guaranteeing persistent execution history across container restarts) is intentionally deferred to **P3**.
4. **In-Process Single-Instance Execution Lock:**  
   The current concurrency lock prevents overlapping runs within a single backend Node.js instance. Multi-replica horizontal scaling with distributed locking and durable job queues is part of **P3**.
