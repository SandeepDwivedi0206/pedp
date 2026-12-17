# Database Layer (`database/`)

Contains PostgreSQL initialization scripts executed automatically on container startup via `/docker-entrypoint-initdb.d`:

- `init/01_schema.sql`: Normalized `claims` and `payments` tables, foreign key and check constraints, and `updated_at` trigger.
- `init/02_indexes.sql`: B-tree and composite indexes optimized for pagination, filtering, claim-payment joins, and financial reporting aggregations.

## Synthetic Data Seeding

Synthetic data generation (>=10,000 claims and >=5,000 payments) is implemented in `backend/src/db/seed.js` using fast batched inserts and 100% fabricated identifiers (`CLM-SYN-*`, `PAY-SYN-*`, `ACC-SYN-*`, `FND-SYN-*`, `PRV-SYN-*`, `BILL-*`).

## Sprint 5 Readiness

Indexes in `02_indexes.sql` are named consistently (`idx_claims_*`, `idx_payments_*`) so Sprint 5 bottleneck demonstrations can toggle specific indexes and measure query latency impact with JMeter and Datadog.
