# 15-Minute Executive & Stakeholder Live Demo Script

This script guides a presenter through a crisp, high-impact **15-minute live demonstration** of the **Performance Engineering Demo Platform (PEDP)** for engineering leaders, architects, QA managers, and product stakeholders.

---

## Pre-Demo Checklist (5 Minutes Before Meeting)

1. Confirm Docker stack is healthy:
   ```powershell
   docker compose ps
   # Expect: pedp-postgres (healthy), pedp-backend (healthy), pedp-frontend (healthy)
   ```
2. Reset all bottlenecks and verify clean state:
   ```powershell
   Invoke-RestMethod -Method Post -Uri http://localhost:3001/api/admin/bottlenecks/reset `
     -Headers @{ "X-PEDP-Admin-Token" = "pedp_local_admin_token" }
   ```
3. Open **2 browser tabs** side-by-side:
   - Tab 1: **PEDP React Dashboard** — `http://localhost:3000`
   - Tab 2: **Latest Executive HTML Report** (opened from Section F)
   - *(Optional Tab 3 if using a Datadog demo account)*: Datadog PEDP 14-widget Dashboard
4. Keep one PowerShell terminal ready at `c:\Users\SandeepDwivedi(techc\Downloads\pedp`.

---

## Minute-by-Minute Presentation Flow

### 0:00 – 2:00 | Introduction & Safe Architecture Framing
- **Key Message**: *"Performance engineering fails when teams wait until production incidents to measure latency. Today we'll demonstrate a repeatable, isolated, zero-PII Performance Engineering platform."*
- Point to the **Navbar** on `http://localhost:3000`:
  - Show `HEALTHY` status, `Local Fallback` (or `Datadog Active`), and emphasize the **100% synthetic dataset** (10,000 fabricated `CLM-SYN-*` claims and 5,000 `PAY-SYN-*` payments — zero real patient or client data).
  - Briefly reference `docs/architecture.md`: isolated Docker network, PostgreSQL 16, Node.js Billing API, Apache JMeter 5.6.3, Datadog APM/DogStatsD, React + Chart.js, and Automated Executive Reporting.

### 2:00 – 5:00 | Baseline Visibility & Live Load Execution
- Scroll through **Section A (Executive Overview)**, **Section B (API Performance)**, **Section C (Infrastructure & PostgreSQL Pool)**, and **Section D (Performance Trends)**.
- Highlight that every number carries an explicit **measured data source label** — no mock or fabricated charts.
- In the **Test Execution Manager** (or PowerShell), kick off a quick 15–20s **Load** or **Billing Workflow** baseline run:
  - Enter Admin Token `pedp_local_admin_token` → select `billing-workflow` → `15 VUs`, `15s duration` → click **Start Test Run**.
  - Point out the singleton execution lock (`409` protection), real-time progress indicator, and live charts updating as requests hit PostgreSQL.
- Call out the clean baseline KPIs (typically **P95 ~15–25 ms**, **0.00% errors**, **~60+ req/s**).

### 5:00 – 9:00 | Live Bottleneck Simulation (Controlled Degradation)
- **Key Message**: *"Now let's simulate what happens when an unindexed query or slow database regression slips into a release."*
- Open the **Bottleneck Simulation Lab** panel in the dashboard:
  - Toggle **Slow DB Query** ON (`250 ms`) and click **Apply Bottlenecks**.
  - Point out the **pulsing red Bottleneck Alert badge** in the Navbar — safety transparency at a glance.
  - Also demonstrate dropping PostgreSQL indexes (`Disable Indexes`) and highlight the live **`EXPLAIN ANALYZE`** plan switching to a Sequential Scan.
- Trigger a second identical `15 VUs / 15s` run.
- Watch **Section B & Section D** react in real time: P95 jumps from ~20 ms to **~260+ ms** and throughput drops by **~50%+**.
- Scroll to **Section E (Automated Bottleneck Analysis)**:
  - Lower the P95 threshold to `200 ms` if needed to highlight an instant **`VERDICT: FAIL`** transition.
  - Point out the engineering discipline: **Observed Measurement** (verified facts) is strictly separated from **Hypothesis (unverified root cause)** + **Verify via** instructions!

### 9:00 – 12:00 | Real Optimization & Measurable Recovery
- **Key Message**: *"Now let's remediate the bottleneck using real engineering optimizations — restoring indexes and enabling Financial Report TTL caching."*
- In the **Bottleneck & Optimizations Lab**:
  1. Click **Reset All Bottlenecks** (Navbar alert clears).
  2. Click **Restore Indexes** → point to the live `EXPLAIN ANALYZE` confirming Index Scans are back (`8/8 indexes active`).
  3. Toggle **Financial Report Cache** ON (`30s TTL`) → show `X-PEDP-Cache: HIT` counters incrementing on repeated `/api/reports/financial` requests.
- Trigger a third identical `15 VUs / 15s` run.
- Watch latency snap back to **~15–25 ms P95** and throughput double back to baseline levels!

### 12:00 – 14:00 | Before-vs-After Comparison & Automated Executive Reports
- Scroll to **Section F (Test Execution History & Before-and-After Comparison)**:
  - Select the **Degraded** run as **Baseline (Before)** and the **Optimized** run as **Candidate (After)**.
  - Show the green delta KPI cards (**~-90% P95 latency reduction**, **~+120% throughput recovery**) and side-by-side Chart.js comparison bar chart.
  - Click **Open Comparison HTML Report ↗** to display the self-contained **14-section print-ready Executive Report** (also downloadable as **JSON** for CI/CD pipelines and **CSV** for spreadsheet analysis).
  - Optionally click **JMeter ↗** on any JMeter run to show the native Apache JMeter HTML Dashboard.

### 14:00 – 15:00 | Production Adoption & Q&A
- Summarize the phased adoption path (`docs/production-adoption-roadmap.md`):
  1. **Phase 1**: Adopt JMeter JMX suites & synthetic seeding in non-production Staging/QA.
  2. **Phase 2**: Integrate `analysis/analyzer.js` verdicts (`PASS`/`WARN`/`FAIL`) as automated CI/CD release gates.
  3. **Phase 3**: Enable Datadog APM + SLO burn-rate alerts across real microservices.

---

## Fallback Plan (If Live Network or Docker Hiccups During Demo)
- All previously recorded real JMeter runs (`smoke`, `load`, `stress`, `spike`, `endurance`, `billing-workflow`, plus the 3-stage Baseline/Degraded/Optimized runs) are already persisted in `jmeter/results/` and `reports/`.
- You can immediately select any two historical runs in **Section F** to demonstrate the full dashboard, automated analysis verdicts, Before-vs-After comparison charts, and 14-section HTML/JSON/CSV executive reports without waiting for a new run.
