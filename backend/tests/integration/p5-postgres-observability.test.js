/**
 * PEDP P5 — Real PostgreSQL 16 Observability Persistence Integration Tests
 *
 * Covers:
 *   1. Migration 007 + Billing table preservation + schema validation
 *   2. Provider CRUD, AES-256-GCM encrypted credentials at rest (zero plaintext in DB),
 *      credential rotation without secret exposure, and audit redaction
 *   3. Application/Environment mapping CRUD + multi-entity infra + target DB isolation
 *   4. Atomic concurrent collection claim guard (prevents duplicate overlapping collection)
 *   5. Immutable historical snapshots (trigger blocks UPDATE) + idempotent metric writes
 *   6. Retention cleanup protects baseline-referenced run telemetry while purging expired unreferenced data
 *   7. Transaction rollback leaves zero orphan rows on failure
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const request = require('supertest');

const app = require('../../src/app');
const config = require('../../src/config/env');
const db = require('../../src/db/pool');
const { runMigrations, validateSchema } = require('../../src/db/migrate');
const { setDbPersistenceEnabled, setWorkerId } = require('../../src/persistence/persistenceState');
const { runRetentionCleanup } = require('../../src/persistence/retentionService');
const observabilityRepository = require('../../src/observability/observabilityRepository');
const { normalizeMetricPoint } = require('../../src/observability/telemetryNormalizer');

const ADMIN_TOKEN = config.security.adminApiToken;

const PG_CONFIG = {
  host: process.env.PEDP_TEST_PG_HOST || '127.0.0.1',
  port: Number(process.env.PEDP_TEST_PG_PORT || process.env.POSTGRES_PORT || 5439),
  database: process.env.PEDP_TEST_PG_DB || 'pedp_p5_test',
  user: process.env.PEDP_TEST_PG_USER || 'pedp_user',
  password: process.env.PEDP_TEST_PG_PASSWORD || 'pedp_local_dev_password',
  max: 15,
  connectionTimeoutMillis: 3000,
};

describe('P5 Real PostgreSQL 16 Observability Persistence, Immutability, Concurrency & Retention', () => {
  let pool;

  before(async () => {
    pool = new Pool(PG_CONFIG);
    await pool.query('SELECT 1');

    // Create synthetic Billing tables first to verify zero destructive impact
    await pool.query(`
      CREATE TABLE IF NOT EXISTS claims (
        id SERIAL PRIMARY KEY,
        claim_id VARCHAR(64) UNIQUE NOT NULL,
        member_id VARCHAR(64) NOT NULL,
        provider_name VARCHAR(120) NOT NULL,
        claim_amount NUMERIC(12,2) NOT NULL,
        status VARCHAR(32) NOT NULL,
        claim_date DATE NOT NULL
      );
      INSERT INTO claims (claim_id, member_id, provider_name, claim_amount, status, claim_date)
      VALUES ('CLM-P5-001', 'MEM-P5-1', 'Synthetic Clinic', 250.00, 'APPROVED', '2026-01-10')
      ON CONFLICT (claim_id) DO NOTHING;
    `);

    await runMigrations({ pool });
    db.setPool(pool);
    setDbPersistenceEnabled(true);
    setWorkerId('p5-pg-test-worker');

    // Seed two perf_runs for testing correlation, concurrency & retention
    await pool.query(`
      INSERT INTO perf_runs (run_id, application_id, environment_id, application_name, scenario, status, workload_config, requested_target, started_at, completed_at, created_at)
      VALUES
        ('p5-run-protected', 'sample-billing', 'sample-billing-default', 'Sample Billing API', 'load', 'COMPLETED', '{}'::jsonb, 'http://127.0.0.1:3001', NOW() - INTERVAL '120 days', NOW() - INTERVAL '120 days' + INTERVAL '2 minutes', NOW() - INTERVAL '120 days'),
        ('p5-run-expired',   'sample-billing', 'sample-billing-default', 'Sample Billing API', 'load', 'COMPLETED', '{}'::jsonb, 'http://127.0.0.1:3001', NOW() - INTERVAL '120 days', NOW() - INTERVAL '120 days' + INTERVAL '2 minutes', NOW() - INTERVAL '120 days')
      ON CONFLICT (run_id) DO NOTHING;
    `);

    // Reference p5-run-protected in perf_baselines
    await pool.query(`
      INSERT INTO perf_baselines (application_id, environment_id, scenario, run_id, version, is_active, metrics_json)
      VALUES ('sample-billing', 'sample-billing-default', 'load', 'p5-run-protected', 1, TRUE, '{"p95ResponseTimeMs":220}'::jsonb)
      ON CONFLICT DO NOTHING;
    `);
  });

  after(async () => {
    setDbPersistenceEnabled(false);
    if (pool) await pool.end();
  });

  it('1. Applies migration 007 cleanly, passes schema validation, and preserves Billing claims table', async () => {
    const val = await validateSchema(pool);
    assert.equal(val.valid, true);
    const claimsRes = await pool.query(`SELECT claim_id FROM claims WHERE claim_id = 'CLM-P5-001'`);
    assert.equal(claimsRes.rows.length, 1);
  });

  it('2. Persists providers with AES-256-GCM encrypted credentials, supports rotation without leaking secrets, and records sanitized audit events', async () => {
    const rawApiKey = 'dd-api-ultra-secret-99112233';
    const rawAppKey = 'dd-app-ultra-secret-44556677';

    const createRes = await request(app)
      .post('/api/observability/providers')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        providerKey: 'dd-pg-test',
        providerType: 'datadog',
        displayName: 'Datadog PG Integration',
        site: 'datadoghq.eu',
        credentials: { apiKey: rawApiKey, appKey: rawAppKey },
      });

    assert.equal(createRes.status, 201);
    assert.ok(!JSON.stringify(createRes.body).includes(rawApiKey));
    assert.ok(!JSON.stringify(createRes.body).includes(rawAppKey));
    assert.equal(createRes.body.data.credentials.apiKey.mode, 'aes-256-gcm');

    // Verify raw PostgreSQL row contains ZERO plaintext secrets
    const dbRow = await pool.query(
      `SELECT encrypted_credentials_json FROM perf_observability_providers WHERE provider_key = 'dd-pg-test'`
    );
    const rawJson = JSON.stringify(dbRow.rows[0].encrypted_credentials_json);
    assert.ok(!rawJson.includes(rawApiKey));
    assert.ok(!rawJson.includes(rawAppKey));
    assert.equal(dbRow.rows[0].encrypted_credentials_json.apiKey.__enc, 'v1');

    // Rotate API key while preserving App key
    const rotRes = await request(app)
      .put('/api/observability/providers/dd-pg-test')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        site: 'datadoghq.eu',
        credentials: { apiKey: 'dd-api-rotated-key-88776655' },
      });
    assert.equal(rotRes.status, 200);
    assert.ok(!JSON.stringify(rotRes.body).includes('dd-api-rotated-key-88776655'));

    const internal = await observabilityRepository.getProviderWithSecretsInternal('dd-pg-test', { pool });
    assert.equal(internal.credentials.apiKey, 'dd-api-rotated-key-88776655');
    assert.equal(internal.credentials.appKey, rawAppKey);

    // Verify audit events contain ZERO secrets
    const auditRes = await pool.query(
      `SELECT action, metadata_json FROM perf_audit_events WHERE entity_type = 'observability_provider' AND entity_id = 'dd-pg-test'`
    );
    assert.ok(auditRes.rows.length >= 2);
    assert.ok(!JSON.stringify(auditRes.rows).includes(rawApiKey));
    assert.ok(!JSON.stringify(auditRes.rows).includes('dd-api-rotated-key-88776655'));
  });

  it('3. Persists Application/Environment mappings with multi-entity infra and target DB isolation', async () => {
    const mapRes = await request(app)
      .post('/api/observability/mappings')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        mappingKey: 'billing-staging-dd-map',
        providerKey: 'dd-pg-test',
        applicationId: 'sample-billing',
        environmentId: 'sample-billing-default',
        providerService: 'pedp-billing-api',
        providerEnv: 'performance-demo',
        infraEntities: [
          { type: 'host', name: 'billing-api-01' },
          { type: 'container', name: 'billing-ctr-01' },
        ],
        dbConfig: { engine: 'postgresql', targetDbInstance: 'billing-pg-target', targetDbName: 'billing_app' },
        runtimeConfig: { runtime: 'nodejs', instrumented: true },
        customTags: { team: 'billing' },
      });

    assert.equal(mapRes.status, 201);
    assert.equal(mapRes.body.data.infraEntities.length, 2);
    assert.equal(mapRes.body.data.dbConfig.role, 'target_application_database');
  });

  it('4. Enforces atomic concurrent collection claim guard, immutable snapshots, idempotent metrics, and rollback safety', async () => {
    const provider = await observabilityRepository.getProvider('dd-pg-test', { pool });
    const winStart = '2026-12-17T10:00:00.000Z';
    const winEnd = '2026-12-17T10:05:00.000Z';

    // Concurrent claims for the same (run, provider, window) — exactly ONE must succeed!
    const [c1, c2] = await Promise.all([
      observabilityRepository.claimCollectionRun({
        runId: 'p5-run-protected',
        providerId: provider.id,
        applicationId: 'sample-billing',
        environmentId: 'sample-billing-default',
        windowStart: winStart,
        windowEnd: winEnd,
        pool,
      }),
      observabilityRepository.claimCollectionRun({
        runId: 'p5-run-protected',
        providerId: provider.id,
        applicationId: 'sample-billing',
        environmentId: 'sample-billing-default',
        windowStart: winStart,
        windowEnd: winEnd,
        pool,
      }),
    ]);

    const claimedCount = [c1, c2].filter((c) => c.claimed).length;
    assert.equal(claimedCount, 1);
    const winner = c1.claimed ? c1.collectionRun : c2.collectionRun;

    // Duplicate metric points inside same finalize must insert idempotently (count = 1, not 2!)
    const dupPoint = normalizeMetricPoint({
      metricName: 'infra.cpu.utilization',
      timestamp: '2026-12-17T10:01:00.000Z',
      value: 74.5,
      dimensions: { host: 'billing-api-01' },
    });

    const persisted = await observabilityRepository.finalizeCollectionAndPersistSnapshot({
      collectionRunId: winner.id,
      runId: 'p5-run-protected',
      providerId: provider.id,
      applicationId: 'sample-billing',
      environmentId: 'sample-billing-default',
      status: 'COMPLETED',
      windowStart: winStart,
      windowEnd: winEnd,
      correlation: { level: 'exact', confidence: 0.98, evidence: { runIdTagMatched: true } },
      availability: { apm: 'available', infrastructure: 'available' },
      metrics: [dupPoint, dupPoint],
      traces: [
        {
          traceId: 'tr-pg-1',
          spanId: 'sp-pg-1',
          serviceName: 'pedp-billing-api',
          operationName: 'http.request',
          startTimestampUtc: '2026-12-17T10:01:00.000Z',
          durationMs: 95,
          status: 'ok',
          isError: false,
          correlationLevel: 'exact',
          attributes: { 'http.method': 'GET' },
        },
      ],
      persistTraces: true,
      pool,
    });
    assert.equal(persisted.insertedMetrics, 1);
    assert.equal(persisted.insertedTraces, 1);

    // Immutability trigger blocks UPDATE on perf_telemetry_snapshots
    await assert.rejects(
      pool.query(
        `UPDATE perf_telemetry_snapshots SET summary_json = '{"tampered":true}'::jsonb WHERE id = $1`,
        [persisted.snapshot.id]
      ),
      /Historical telemetry snapshots are immutable/
    );

    // Transaction rollback leaves zero orphan snapshot rows when metric insert violates constraint
    const countBefore = (await pool.query(`SELECT COUNT(*)::int AS c FROM perf_telemetry_snapshots`)).rows[0].c;
    const claim2 = await observabilityRepository.claimCollectionRun({
      runId: 'p5-run-expired',
      providerId: provider.id,
      applicationId: 'sample-billing',
      windowStart: '2026-12-17T11:00:00.000Z',
      windowEnd: '2026-12-17T11:05:00.000Z',
      pool,
    });
    await assert.rejects(
      observabilityRepository.finalizeCollectionAndPersistSnapshot({
        collectionRunId: claim2.collectionRun.id,
        runId: 'p5-run-expired',
        providerId: provider.id,
        applicationId: 'sample-billing',
        status: 'COMPLETED',
        windowStart: '2026-12-17T11:00:00.000Z',
        windowEnd: '2026-12-17T11:05:00.000Z',
        metrics: [
          {
            domain: 'INVALID_DOMAIN_TRIGGERS_CHECK_CONSTRAINT',
            metricName: 'bad',
            unit: 'ms',
            aggregation: 'avg',
            timestampUtc: '2026-12-17T11:01:00.000Z',
            value: 1,
            availability: 'available',
            dimensions: {},
            dimensionsHash: 'abc',
          },
        ],
        pool,
      })
    );
    const countAfter = (await pool.query(`SELECT COUNT(*)::int AS c FROM perf_telemetry_snapshots`)).rows[0].c;
    assert.equal(countAfter, countBefore);

    // Mark expired collection finalized with old created_at so retention test verifies protection!
    const expSnap = await observabilityRepository.finalizeCollectionAndPersistSnapshot({
      collectionRunId: claim2.collectionRun.id,
      runId: 'p5-run-expired',
      providerId: provider.id,
      applicationId: 'sample-billing',
      status: 'COMPLETED',
      windowStart: '2026-12-17T11:00:00.000Z',
      windowEnd: '2026-12-17T11:05:00.000Z',
      metrics: [dupPoint],
      traces: [
        {
          traceId: 'tr-exp-1',
          spanId: 'sp-exp-1',
          serviceName: 'pedp-billing-api',
          operationName: 'http.request',
          startTimestampUtc: '2026-12-17T11:01:00.000Z',
          durationMs: 40,
          status: 'ok',
          isError: false,
          correlationLevel: 'strong_mapping',
          attributes: {},
        },
      ],
      persistTraces: true,
      pool,
    });

    // Backdate BOTH snapshots & traces beyond retention window
    await pool.query(
      `UPDATE perf_telemetry_traces SET created_at = NOW() - INTERVAL '120 days'`
    );
    // Bypass immutability trigger briefly only for test backdating by inserting old timestamp? No — instead test retention with telemetryMetricsDays=0.00001?
    // Even cleaner: runRetentionCleanup with `now = new Date(Date.now() + 130 * 86400 * 1000)`!
    const futureNow = new Date(Date.now() + 130 * 86400 * 1000);
    const retSummary = await runRetentionCleanup({
      pool,
      now: futureNow,
      overrides: {
        completedMetadataDays: 365, // Keep perf_runs rows so we specifically test telemetry snapshot/trace retention
        telemetryMetricsDays: 90,
        telemetryTracesDays: 14,
      },
    });

    assert.equal(retSummary.telemetryTracesPurged, 1); // p5-run-expired trace purged; p5-run-protected trace kept!
    assert.equal(retSummary.telemetrySnapshotsPurged, 1); // p5-run-expired snapshot purged; p5-run-protected kept!

    const protectedSnapStillExists = await observabilityRepository.getLatestSnapshotForRun('p5-run-protected', { pool });
    const expiredSnapDeleted = await observabilityRepository.getLatestSnapshotForRun('p5-run-expired', { pool });
    assert.ok(protectedSnapStillExists);
    assert.equal(expiredSnapDeleted, null);
    assert.ok(expSnap.snapshot);
  });
});
