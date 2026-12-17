# PEDP Setup & Operations Guide

This guide covers bringing up the full **Performance Engineering Demo Platform (PEDP)** stack locally on Windows (PowerShell), macOS, or Linux.

---

## 1. Prerequisites

| Tool | Minimum Version | Verified On |
|------|----------------|-------------|
| Docker Engine / Docker Desktop | 24.x+ | Docker 29.9.3 |
| Docker Compose | v2.20+ | Docker Compose v5.7.0 |
| Node.js (for local tests & helper scripts) | 20.x+ | Node v25.2.1 |
| PowerShell / Bash | PowerShell 5.1+ / Bash 4+ | Windows 10/11 PowerShell |

---

## 2. Quick Start (Core Stack)

```powershell
# 1. Clone or navigate to the PEDP directory
cd c:\Users\SandeepDwivedi(techc\Downloads\pedp

# 2. Create local environment file from template (optional — sensible dev defaults work out of the box)
Copy-Item .env.example .env

# 3. Build and start PostgreSQL 16, synthetic DB seeder, Billing API, and React Dashboard
docker compose up -d --build

# 4. Wait ~15 seconds and verify all core services are healthy
docker compose ps
Invoke-RestMethod http://localhost:3001/health
```

### Accessing the Platform
- **React Performance Dashboard**: [http://localhost:3000](http://localhost:3000)
- **Sample Billing REST API**: [http://localhost:3001](http://localhost:3001)
- **Live Metrics JSON**: [http://localhost:3001/api/metrics](http://localhost:3001/api/metrics)
- **Default Local Admin Token** (for Dashboard Test Runner, Bottleneck Lab, Optimizations): `pedp_local_admin_token` (override via `ADMIN_API_TOKEN` in `.env`).

---

## 3. Optional Docker Compose Profiles

PEDP uses Compose profiles to keep the default footprint lightweight while enabling full enterprise tooling on demand:

| Profile | Command | What It Adds |
|---------|---------|--------------|
| **JMeter Load Generator** | `docker compose --profile jmeter build jmeter` | Isolated Apache JMeter 5.6.3 + Datadog Backend Listener 1.0.0 container |
| **Redis External Cache** | `docker compose --profile cache up -d` | `redis:7-alpine` for Financial Report caching (set `REDIS_HOST=redis` in `.env`) |
| **Datadog Observability** | `docker compose --profile datadog up -d` | `datadog-agent` container for live APM, DogStatsD, Container & PostgreSQL metrics (requires `DD_API_KEY` in `.env`) |

---

## 4. Running Automated Test Suites

```powershell
# Backend unit & API tests (37 tests — no live DB required)
npm --prefix backend test

# Backend live integration tests (requires running Docker Compose stack)
npm --prefix backend run test:integration

# JMeter framework & JMX structural validation tests (4 tests)
node --test jmeter/scripts/test-jmeter-framework.js

# Automated Analysis Engine & Executive Report Generator unit tests (5 tests)
node analysis/test-analysis.js
```

---

## 5. Re-Seeding Synthetic Data

The `db-seeder` container runs automatically on `docker compose up` and checks whether data already exists (idempotent). To force a clean re-seed of 10,000 synthetic claims and 5,000 synthetic payments:

```powershell
docker compose run --rm -e SEED_FORCE=true db-seeder
```

---

## 6. Stopping & Cleaning Up

```powershell
# Stop containers while preserving PostgreSQL volume & test results
docker compose down

# Full reset (removes PostgreSQL volume too; next `up` re-initializes & re-seeds cleanly)
docker compose down -v
```

---

## 7. Common Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| Port `3000`, `3001`, or `5432` already in use | Another local service holds the port | Override `FRONTEND_PORT`, `PORT`, or `POSTGRES_PORT` in `.env` |
| `403 Forbidden` on Dashboard Test Runner or Bottleneck Lab | Missing or mismatched `X-PEDP-Admin-Token` | Enter the value of `ADMIN_API_TOKEN` (default `pedp_local_admin_token`) in the Dashboard Admin Token field |
| `409 Conflict` when starting a managed test run | Another managed test is currently active | Wait for the active run to finish or click **Stop Active Run** |
| Windows line-ending issues in `.sh` scripts | Git autocrlf converted LF to CRLF | `.gitattributes` enforces LF, and the JMeter container's `/usr/local/bin/pedp-jmeter-entrypoint` automatically strips `\r` if present |
| Datadog shows `local-fallback` | `DD_API_KEY` is unset (expected default) | All features work locally; set `DD_API_KEY` in `.env` and start `--profile datadog` only when using a dedicated Datadog demo account |
