/**
 * PEDP P4.1 — Real PostgreSQL 16 Workload Domain, Immutable Versioning, Transactions, FK Protection & API Integration Tests
 *
 * Requires an isolated PostgreSQL 16 instance (PEDP_TEST_PG_PORT / POSTGRES_* env vars).
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Pool } = require('pg');
const request = require('supertest');

const app = require('../../src/app');
const config = require('../../src/config/env');
const db = require('../../src/db/pool');
const { runMigrations, validateSchema, getMigrationStatus, listMigrationFiles } = require('../../src/db/migrate');
const { setDbPersistenceEnabled, setWorkerId } = require('../../src/persistence/persistenceState');
const workloadRepository = require('../../src/persistence/workloadRepository');
const runQueueRepository = require('../../src/persistence/runQueueRepository');
const { queryAuditEvents } = require('../../src/persistence/auditRepository');
const appConfigService = require('../../src/services/appConfigService');
const testService = require('../../src/services/testExecutionService');

const ADMIN_TOKEN = config.security.adminApiToken;

const PG_CONFIG = {
  host: process.env.PEDP_TEST_PG_HOST || '127.0.0.1',
  port: Number(process.env.PEDP_TEST_PG_PORT || process.env.POSTGRES_PORT || 5439),
  database: process.env.PEDP_TEST_PG_DB || 'pedp_p4_test',
  user: process.env.PEDP_TEST_PG_USER || 'pedp_user',
  password: process.env.PEDP_TEST_PG_PASSWORD || 'pedp_local_dev_password',
  max: 15,
  connectionTimeoutMillis: 3000,
};

const VALID_JTL_FAST = [
  'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads',
  '1767261600000,20,GET /api/claims,200,OK,vu-1,text,true,,512,64,2,2',
  '1767261602000,30,GET /api/claims,200,OK,vu-1,text,true,,512,64,2,2',
].join('\n');

const VALID_JTL_SLOW = [
  'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads',
  '1767261600000,95,GET /api/claims,200,OK,vu-1,text,true,,512,64,2,2',
  '1767261602000,115,GET /api/claims,200,OK,vu-1,text,true,,512,64,2,2',
].join('\n');

function createMockChild(pid = 64001) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => true;
  return child;
}

describe('P4.1 Real PostgreSQL 16 Workload Domain, Immutable Versioning, FK Protection & Execution Contract Integration', () => {
  let pool;
  let tempRoot;
  let tempResultsDir;
  let savedEnv = {};

  const ENV_KEYS = [
    'JMETER_RESULTS_DIR',
    'PEDP_ALLOWED_PRIVATE_CIDRS',
    'PEDP_ALLOWED_TARGET_HOSTS',
    'PEDP_ALLOW_PRIVATE_TARGETS',
    'PEDP_MAX_VUS',
    'PEDP_MAX_RPS',
    'PEDP_MAX_TEST_DURATION_SECONDS',
    'PEDP_MAX_CONCURRENT_RUNS',
    'PEDP_MAX_STAGES',
  ];

  before(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pedp-p4-pg-'));
    tempResultsDir = path.join(tempRoot, 'results');
    fs.mkdirSync(tempResultsDir, { recursive: true });
    process.env.JMETER_RESULTS_DIR = tempResultsDir;
    process.env.PEDP_ALLOWED_PRIVATE_CIDRS = '127.0.0.1/32,10.20.0.0/16';
    process.env.PEDP_ALLOWED_TARGET_HOSTS = 'qa.staging.internal,restricted.staging.internal';
    process.env.PEDP_MAX_VUS = '200';
    process.env.PEDP_MAX_RPS = '500';
    process.env.PEDP_MAX_TEST_DURATION_SECONDS = '3600';
    process.env.PEDP_MAX_CONCURRENT_RUNS = '1';
    process.env.PEDP_MAX_STAGES = '12';

    pool = new Pool(PG_CONFIG);
    await pool.query('SELECT 1');
    db.setPool(pool);

    // Seed synthetic Billing tables BEFORE migrations to verify zero modification
    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../../../database/init/01_schema.sql'), 'utf8');
    const idxSql = fs.readFileSync(path.resolve(__dirname, '../../../database/init/02_indexes.sql'), 'utf8');
    await pool.query(schemaSql);
    await pool.query(idxSql);
    await pool.query(
      `INSERT INTO claims (claim_id, account_id, funder_id, provider_id, billing_code, claim_amount, claim_status, submission_date)
       VALUES ('CLM-P4-001', 'ACC-P4-01', 'FND-P4-01', 'PRV-P4-01', 'CPT-200', 410.00, 'PAID', '2026-02-01')
       ON CONFLICT (claim_id) DO NOTHING`
    );
    await pool.query(
      `INSERT INTO payments (payment_id, claim_id, payment_amount, payment_status, payment_date)
       VALUES ('PAY-P4-001', 'CLM-P4-001', 410.00, 'COMPLETED', '2026-02-02')
       ON CONFLICT (payment_id) DO NOTHING`
    );

    const mig = await runMigrations({ pool });
    assert.equal(mig.validation.valid, true);
    assert.equal(mig.applied.length, listMigrationFiles().length);

    // Idempotent second migration pass
    const mig2 = await runMigrations({ pool });
    assert.equal(mig2.applied.length, 0);
    assert.equal(mig2.skipped.length, listMigrationFiles().length);

    setDbPersistenceEnabled(true);
    setWorkerId('pedp-p4-test-worker');
  });

  after(async () => {
    testService.resetStateForTesting();
    setDbPersistenceEnabled(false);
    if (pool) {
      await db.closePool();
    }
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    testService.resetStateForTesting();
    appConfigService.resetCacheForTesting();
  });

  it('1. Migrations preserve synthetic Billing tables and pass checksum + schema validation', async () => {
    const claimRow = await pool.query(`SELECT claim_id FROM claims WHERE claim_id = 'CLM-P4-001'`);
    const payRow = await pool.query(`SELECT payment_id FROM payments WHERE payment_id = 'PAY-P4-001'`);
    assert.equal(claimRow.rows.length, 1);
    assert.equal(payRow.rows.length, 1);

    const status = await getMigrationStatus({ pool });
    assert.ok(status.length >= 5);
    assert.ok(status.every((m) => m.applied && m.checksumMatch));

    const val = await validateSchema(pool);
    assert.equal(val.valid, true);
  });

  it('2. Versioned Workload API: creates VU and RPS workloads, preserves immutable versions on PUT/POST versions, and blocks direct SQL spec mutation', async () => {
    // Create VU workload v1 via POST /api/workloads
    const createRes = await request(app)
      .post('/api/workloads')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        workloadId: 'billing-core-load',
        name: 'Billing Core Load',
        description: 'Steady baseline VU workload',
        applicationId: 'sample-billing',
        environmentId: 'sample-billing-default',
        pattern: 'load',
        loadModel: 'vu',
        virtualUsers: 35,
        durationSeconds: 180,
        rampUpSeconds: 20,
        thinkTimeMs: 400,
      });
    assert.equal(createRes.statusCode, 201);
    assert.equal(createRes.body.data.workloadId, 'billing-core-load');
    assert.equal(createRes.body.data.versionNumber, 1);
    assert.equal(createRes.body.data.isLatest, true);
    const v1DbId = createRes.body.data.dbId;
    const v1Hash = createRes.body.data.definitionHash;

    // Update via PUT /api/workloads/:id -> preserves v1, creates immutable v2
    const putRes = await request(app)
      .put('/api/workloads/billing-core-load')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        name: 'Billing Core Load Stepped',
        pattern: 'stress',
        loadModel: 'vu',
        stages: [
          { stageId: 'ramp', name: 'Warm Load', durationSeconds: 60, targetVus: 30, rampUpSeconds: 10, executionOrder: 1 },
          { stageId: 'peak', name: 'Peak Load', durationSeconds: 120, targetVus: 90, rampUpSeconds: 20, executionOrder: 2 },
        ],
      });
    assert.equal(putRes.statusCode, 201);
    assert.equal(putRes.body.data.versionNumber, 2);
    assert.equal(putRes.body.data.stages.length, 2);
    assert.notEqual(putRes.body.data.definitionHash, v1Hash);

    // Explicitly create v3 via POST /api/workloads/:id/versions (RPS model)
    const v3Res = await request(app)
      .post('/api/workloads/billing-core-load/versions')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        name: 'Billing Core RPS Target',
        pattern: 'load',
        loadModel: 'rps',
        targetRps: 120,
        concurrencyLimit: 80,
        durationSeconds: 120,
        rampUpSeconds: 15,
      });
    assert.equal(v3Res.statusCode, 201);
    assert.equal(v3Res.body.data.versionNumber, 3);
    assert.equal(v3Res.body.data.loadModel, 'rps');
    assert.equal(v3Res.body.data.targetRps, 120);

    // List all versions -> v3, v2, v1 preserved intact
    const versionsRes = await request(app).get('/api/workloads/billing-core-load/versions');
    assert.equal(versionsRes.statusCode, 200);
    assert.equal(versionsRes.body.total, 3);
    assert.deepEqual(
      versionsRes.body.data.map((v) => v.versionNumber),
      [3, 2, 1]
    );

    // Verify v1 was never altered
    const v1Fetch = await request(app).get('/api/workloads/billing-core-load?version=1');
    assert.equal(v1Fetch.statusCode, 200);
    assert.equal(v1Fetch.body.data.virtualUsers, 35);
    assert.equal(v1Fetch.body.data.definitionHash, v1Hash);

    // List latest workloads
    const listRes = await request(app).get('/api/workloads?applicationId=sample-billing');
    assert.equal(listRes.statusCode, 200);
    assert.ok(listRes.body.data.some((w) => w.workloadId === 'billing-core-load' && w.versionNumber === 3));

    // Database-level immutability trigger rejects direct SQL UPDATE on spec columns!
    await assert.rejects(
      () => pool.query(`UPDATE perf_workload_definitions SET virtual_users = 999 WHERE id = $1`, [v1DbId]),
      /immutable/i
    );
    await assert.rejects(
      () =>
        pool.query(
          `UPDATE perf_workload_stages SET target_vus = 999 WHERE workload_definition_id = $1`,
          [putRes.body.data.dbId]
        ),
      /immutable/i
    );
  });

  it('3. Environment-level workload restrictions and unauthorized target rejection are enforced end-to-end against PostgreSQL', async () => {
    // Register custom target app with strict environment workloadPolicy
    const regRes = await request(app)
      .post('/api/apps')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        name: 'Staging Restricted App',
        description: 'Environment with tightened workload safety bounds',
        baseUrl: 'http://10.20.3.15:8080',
        healthPath: '/health',
        headers: { Authorization: 'Bearer super_secret_p4_token_999' },
        endpoints: [{ label: 'GET /health', method: 'GET', path: '/health', weight: 100 }],
        workloadPolicy: {
          maxVus: 25,
          maxRps: 40,
          maxTestDurationSeconds: 180,
          allowedPatterns: ['smoke', 'load'],
        },
      });
    assert.equal(regRes.statusCode, 201);
    assert.equal(regRes.body.data.headers.Authorization, '[REDACTED]');
    const restrictedAppId = regRes.body.data.id;
    const restrictedEnvId = `${restrictedAppId}-default`;

    // Workload exceeding environment maxVus (30 > 25) must be rejected with 400
    const overEnvVu = await request(app)
      .post('/api/workloads')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        workloadId: 'restricted-over-vu',
        name: 'Exceeds Env Cap',
        applicationId: restrictedAppId,
        environmentId: restrictedEnvId,
        pattern: 'load',
        loadModel: 'vu',
        virtualUsers: 30,
        durationSeconds: 60,
      });
    assert.equal(overEnvVu.statusCode, 400);

    // Disallowed pattern ('stress') for this environment must be rejected with 400
    const disallowedPat = await request(app)
      .post('/api/workloads/validate')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        name: 'Stress Not Allowed',
        applicationId: restrictedAppId,
        environmentId: restrictedEnvId,
        pattern: 'stress',
        loadModel: 'vu',
        virtualUsers: 10,
        durationSeconds: 60,
      });
    assert.equal(disallowedPat.statusCode, 400);
    assert.equal(disallowedPat.body.valid, false);

    // Valid workload within environment policy succeeds
    const okRes = await request(app)
      .post('/api/workloads')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        workloadId: 'restricted-ok-load',
        name: 'Safe Staging Load',
        applicationId: restrictedAppId,
        environmentId: restrictedEnvId,
        pattern: 'load',
        loadModel: 'vu',
        virtualUsers: 20,
        durationSeconds: 120,
      });
    assert.equal(okRes.statusCode, 201);
    assert.equal(okRes.body.effectivePolicy.maxVus, 25);

    // Ensure no secret leaked into workload records or audit log
    const audits = await queryAuditEvents({ limit: 50 }, { pool });
    assert.equal(JSON.stringify(audits).includes('super_secret_p4_token_999'), false);
    assert.equal(JSON.stringify(okRes.body).includes('super_secret_p4_token_999'), false);
  });

  it('4. Concurrent workload creation & concurrent version creation stay consistent under PostgreSQL locks', async () => {
    const payload = {
      workloadId: 'concurrent-race-wl',
      name: 'Concurrent Create Test',
      applicationId: 'sample-billing',
      environmentId: 'sample-billing-default',
      pattern: 'smoke',
      loadModel: 'vu',
      virtualUsers: 5,
      durationSeconds: 30,
    };

    const [c1, c2] = await Promise.all([
      request(app).post('/api/workloads').set('X-PEDP-Admin-Token', ADMIN_TOKEN).send(payload),
      request(app).post('/api/workloads').set('X-PEDP-Admin-Token', ADMIN_TOKEN).send(payload),
    ]);
    const createStatuses = [c1.statusCode, c2.statusCode].sort();
    assert.deepEqual(createStatuses, [201, 409], `Expected [201, 409], got ${JSON.stringify(createStatuses)}`);

    // Concurrent version creation on existing workloadId: advisory xact lock guarantees sequential v2 & v3 with single is_latest=TRUE
    const [vA, vB] = await Promise.all([
      request(app)
        .post('/api/workloads/concurrent-race-wl/versions')
        .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
        .send({ name: 'Concurrent V-A', pattern: 'load', loadModel: 'vu', virtualUsers: 15, durationSeconds: 60 }),
      request(app)
        .post('/api/workloads/concurrent-race-wl/versions')
        .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
        .send({ name: 'Concurrent V-B', pattern: 'load', loadModel: 'vu', virtualUsers: 25, durationSeconds: 90 }),
    ]);
    assert.equal(vA.statusCode, 201);
    assert.equal(vB.statusCode, 201);
    assert.deepEqual([vA.body.data.versionNumber, vB.body.data.versionNumber].sort(), [2, 3]);

    const latestCheck = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM perf_workload_definitions WHERE workload_key = 'concurrent-race-wl' AND is_latest = TRUE AND deleted_at IS NULL`
    );
    assert.equal(latestCheck.rows[0].cnt, 1, 'Exactly one latest active version must exist after concurrent version creation');
  });

  it('5. Transaction rollback leaves zero orphan workload rows when stage insertion fails', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const defRes = await client.query(
        `INSERT INTO perf_workload_definitions (
           workload_key, version_number, is_latest, application_id, environment_id,
           name, pattern, load_model, virtual_users, duration_seconds,
           execution_engine, definition_hash
         ) VALUES (
           'tx-rollback-wl', 1, TRUE, 'sample-billing', 'sample-billing-default',
           'Should Rollback', 'load', 'vu', 10, 60,
           'apache-jmeter-5.6.3', '0000000000000000000000000000000000000000000000000000000000000001'
         ) RETURNING id`
      );
      const defId = defRes.rows[0].id;
      // Violate chk_perf_stage_single_target by passing BOTH target_vus and target_rps
      await assert.rejects(
        () =>
          client.query(
            `INSERT INTO perf_workload_stages (
               workload_definition_id, stage_key, name, execution_order, duration_seconds,
               target_vus, target_rps
             ) VALUES ($1, 'bad-stage', 'Conflicting', 1, 60, 10, 50)`,
            [defId]
          ),
        /chk_perf_stage_single_target/
      );
      await client.query('ROLLBACK');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    const checkOrphan = await pool.query(
      `SELECT id FROM perf_workload_definitions WHERE workload_key = 'tx-rollback-wl'`
    );
    assert.equal(checkOrphan.rows.length, 0, 'Rolled-back workload definition must leave zero rows');
  });

  it('6. Historical execution snapshot integrity, FK ON DELETE RESTRICT protection, soft-delete safety, and version-aware run comparison', async () => {
    // Create workload v1
    const wlV1 = await workloadRepository.createWorkload(
      {
        workloadId: 'history-snapshot-wl',
        name: 'Snapshot Workload V1',
        applicationId: 'sample-billing',
        environmentId: 'sample-billing-default',
        pattern: 'smoke',
        loadModel: 'vu',
        virtualUsers: 3,
        durationSeconds: 30,
        rampUpSeconds: 5,
      },
      { pool }
    );

    // Run 1 referencing workload v1 via single authoritative testExecutionService
    testService.configureExecutorForTesting({
      progressPollMs: 0,
      enableEgressProxy: false,
      spawnImpl: (_cmd, args) => {
        const jtlPath = args[args.indexOf('-l') + 1];
        const htmlDir = args[args.indexOf('-o') + 1];
        const child = createMockChild(64101);
        setImmediate(() => {
          fs.writeFileSync(jtlPath, `${VALID_JTL_FAST}\n`, 'utf8');
          fs.mkdirSync(htmlDir, { recursive: true });
          fs.writeFileSync(path.join(htmlDir, 'index.html'), '<html>Dashboard</html>', 'utf8');
          fs.writeFileSync(path.join(htmlDir, 'statistics.json'), JSON.stringify({ Total: { sampleCount: 2 } }), 'utf8');
          child.emit('close', 0, null);
        });
        return child;
      },
    });

    const run1 = await testService.startManagedRunAsync({
      scenario: 'smoke',
      appId: 'sample-billing',
      workloadId: 'history-snapshot-wl',
      workloadVersion: 1,
      users: 3,
      duration: 30,
      rampUp: 5,
    });
    assert.equal(run1.workloadKey, 'history-snapshot-wl');
    assert.equal(run1.workloadVersion, 1);
    assert.equal(run1.executionContract.workload.definitionHash, wlV1.workload.definitionHash);

    let run1Final;
    for (let i = 0; i < 60; i++) {
      run1Final = await runQueueRepository.getRunById(run1.runId, { pool });
      if (run1Final.status === 'COMPLETED' || run1Final.status === 'FAILED') break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(run1Final.status, 'COMPLETED');

    // Create workload v2 (changed VUs & duration)
    const wlV2 = await workloadRepository.createNewWorkloadVersion(
      'history-snapshot-wl',
      {
        name: 'Snapshot Workload V2',
        pattern: 'load',
        loadModel: 'vu',
        virtualUsers: 12,
        durationSeconds: 45,
        rampUpSeconds: 5,
      },
      { pool }
    );
    assert.equal(wlV2.workload.versionNumber, 2);

    // Run 2 referencing workload v2
    testService.configureExecutorForTesting({
      progressPollMs: 0,
      enableEgressProxy: false,
      spawnImpl: (_cmd, args) => {
        const jtlPath = args[args.indexOf('-l') + 1];
        const htmlDir = args[args.indexOf('-o') + 1];
        const child = createMockChild(64102);
        setImmediate(() => {
          fs.writeFileSync(jtlPath, `${VALID_JTL_SLOW}\n`, 'utf8');
          fs.mkdirSync(htmlDir, { recursive: true });
          fs.writeFileSync(path.join(htmlDir, 'index.html'), '<html>Dashboard</html>', 'utf8');
          fs.writeFileSync(path.join(htmlDir, 'statistics.json'), JSON.stringify({ Total: { sampleCount: 2 } }), 'utf8');
          child.emit('close', 0, null);
        });
        return child;
      },
    });

    const run2 = await testService.startManagedRunAsync({
      scenario: 'load',
      appId: 'sample-billing',
      workloadId: 'history-snapshot-wl',
      workloadVersion: 2,
      users: 12,
      duration: 45,
      rampUp: 5,
    });
    let run2Final;
    for (let i = 0; i < 60; i++) {
      run2Final = await runQueueRepository.getRunById(run2.runId, { pool });
      if (run2Final.status === 'COMPLETED' || run2Final.status === 'FAILED') break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(run2Final.status, 'COMPLETED');

    // Direct SQL DELETE of referenced perf_workload_definitions row MUST fail via FK ON DELETE RESTRICT
    await assert.rejects(
      () => pool.query(`DELETE FROM perf_workload_definitions WHERE id = $1`, [wlV1.workload.dbId]),
      /foreign key constraint|violates foreign key/i
    );

    // Soft-delete workload via API: succeeds while preserving historical runs intact
    const delRes = await request(app)
      .delete('/api/workloads/history-snapshot-wl')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN);
    assert.equal(delRes.statusCode, 200);
    assert.equal(delRes.body.data.workloadId, 'history-snapshot-wl');

    // Historical Run 1 still preserves its exact v1 snapshot & execution contract!
    const historicRun1 = await runQueueRepository.getRunById(run1.runId, { pool });
    assert.equal(historicRun1.workloadVersion, 1);
    assert.equal(historicRun1.executionContract.workload.virtualUsers, 3);
    assert.equal(historicRun1.executionContract.workload.definitionHash, wlV1.workload.definitionHash);

    // Comparison accurately identifies workload versions used by baseline (v1) and candidate (v2)
    const cmp = await testService.compareRunsAsync(run1.runId, run2.runId);
    assert.equal(cmp.baseline.workloadKey, 'history-snapshot-wl');
    assert.equal(cmp.baseline.workloadVersion, 1);
    assert.equal(cmp.baseline.definitionHash, wlV1.workload.definitionHash);
    assert.equal(cmp.candidate.workloadKey, 'history-snapshot-wl');
    assert.equal(cmp.candidate.workloadVersion, 2);
    assert.equal(cmp.candidate.definitionHash, wlV2.workload.definitionHash);
  });

  it('7. Persists journeys and datasets with foreign keys and validates predefined scenario execution contract', async () => {
    const journey = await workloadRepository.createJourney(
      {
        journeyKey: 'billing-read-journey',
        name: 'Billing Read Journey',
        applicationId: 'sample-billing',
        environmentId: 'sample-billing-default',
        steps: [
          { stepKey: 'health', name: 'Health', stepType: 'http_request', httpMethod: 'GET', requestPath: '/health', executionOrder: 1 },
          { stepKey: 'claims', name: 'List Claims', stepType: 'http_request', httpMethod: 'GET', requestPath: '/api/claims', executionOrder: 2 },
        ],
      },
      { pool }
    );
    assert.equal(journey.journeyKey, 'billing-read-journey');
    assert.equal(journey.steps.length, 2);

    const dataset = await workloadRepository.createDataset(
      {
        datasetKey: 'billing-claim-ids',
        name: 'Billing Claim IDs',
        applicationId: 'sample-billing',
        environmentId: 'sample-billing-default',
        format: 'csv',
        storagePath: 'datasets/billing-claim-ids.csv',
        sharingMode: 'shared',
        schemaColumns: ['claim_id'],
        rowCount: 100,
      },
      { pool }
    );
    assert.equal(dataset.datasetKey, 'billing-claim-ids');

    // Verify existing predefined scenario ('billing-workflow') still executes cleanly with sealed executionContract
    testService.configureExecutorForTesting({
      progressPollMs: 0,
      enableEgressProxy: false,
      spawnImpl: (_cmd, args) => {
        const jtlPath = args[args.indexOf('-l') + 1];
        const htmlDir = args[args.indexOf('-o') + 1];
        const child = createMockChild(64109);
        setImmediate(() => {
          fs.writeFileSync(jtlPath, `${VALID_JTL_FAST}\n`, 'utf8');
          fs.mkdirSync(htmlDir, { recursive: true });
          fs.writeFileSync(path.join(htmlDir, 'index.html'), '<html>Dashboard</html>', 'utf8');
          fs.writeFileSync(path.join(htmlDir, 'statistics.json'), JSON.stringify({ Total: { sampleCount: 2 } }), 'utf8');
          child.emit('close', 0, null);
        });
        return child;
      },
    });
    const wfRun = await testService.startManagedRunAsync({
      scenario: 'billing-workflow',
      appId: 'sample-billing',
      users: 5,
      duration: 20,
      rampUp: 2,
    });
    assert.equal(wfRun.scenario, 'billing-workflow');
    assert.equal(wfRun.executionContract.workload.workloadId, 'scenario-billing-workflow');
    assert.equal(wfRun.executionContract.engine.name, 'apache-jmeter-5.6.3');
    for (let i = 0; i < 40; i++) {
      const r = await runQueueRepository.getRunById(wfRun.runId, { pool });
      if (r.status === 'COMPLETED' || r.status === 'FAILED') break;
      await new Promise((res) => setTimeout(res, 25));
    }
  });
});
