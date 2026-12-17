/**
 * PEDP P3 Real PostgreSQL 16 Persistence, Durable Queue, Crash Recovery & Retention Integration Suite
 *
 * Requires an isolated PostgreSQL instance (set PEDP_TEST_PG_PORT / POSTGRES_* env vars).
 * Automatically skips only if PostgreSQL is unreachable on the configured test port.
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
const runQueueRepository = require('../../src/persistence/runQueueRepository');
const slaAndBaselineRepository = require('../../src/persistence/slaAndBaselineRepository');
const { resetMemoryAuditLog, queryAuditEvents } = require('../../src/persistence/auditRepository');
const { migrateLegacyAppTargetsToPostgres } = require('../../src/persistence/configMigration');
const { reconcileOnStartup } = require('../../src/persistence/crashRecovery');
const { runRetentionCleanup } = require('../../src/persistence/retentionService');
const appConfigService = require('../../src/services/appConfigService');
const testService = require('../../src/services/testExecutionService');

const ADMIN_TOKEN = config.security.adminApiToken;

const PG_CONFIG = {
  host: process.env.PEDP_TEST_PG_HOST || '127.0.0.1',
  port: Number(process.env.PEDP_TEST_PG_PORT || process.env.POSTGRES_PORT || 5439),
  database: process.env.PEDP_TEST_PG_DB || 'pedp_p3_test',
  user: process.env.PEDP_TEST_PG_USER || 'pedp_user',
  password: process.env.PEDP_TEST_PG_PASSWORD || 'pedp_local_dev_password',
  max: 10,
  connectionTimeoutMillis: 3000,
};

const VALID_JTL = [
  'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads',
  '1767261600000,24,GET /api/claims,200,OK,vu-1,text,true,,512,64,2,2',
  '1767261602000,36,GET /api/claims,200,OK,vu-1,text,true,,512,64,2,2',
].join('\n');

function createMockChild(pid = 65000) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => true;
  return child;
}

describe('P3 Real PostgreSQL 16 Persistence, Durable Queue, Crash Recovery & Retention', () => {
  let pool;
  let tempRoot;
  let tempResultsDir;
  let savedEnv = {};

  const ENV_KEYS = [
    'JMETER_RESULTS_DIR',
    'PEDP_ALLOWED_PRIVATE_CIDRS',
    'PEDP_ALLOWED_TARGET_HOSTS',
    'PEDP_ALLOW_PRIVATE_TARGETS',
    'PEDP_MAX_CONCURRENT_RUNS',
  ];

  before(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pedp-p3-pg-'));
    tempResultsDir = path.join(tempRoot, 'results');
    fs.mkdirSync(tempResultsDir, { recursive: true });
    process.env.JMETER_RESULTS_DIR = tempResultsDir;
    process.env.PEDP_ALLOWED_PRIVATE_CIDRS = '127.0.0.1/32,10.20.0.0/16';
    process.env.PEDP_ALLOWED_TARGET_HOSTS = 'qa.staging.internal,prod-canary.internal';

    pool = new Pool(PG_CONFIG);
    await pool.query('SELECT 1');
    db.setPool(pool);

    // Initialize clean Billing schema (Sprint 1) + synthetic rows BEFORE P3 migrations
    const schemaSql = fs.readFileSync(
      path.resolve(__dirname, '../../../database/init/01_schema.sql'),
      'utf8'
    );
    const idxSql = fs.readFileSync(
      path.resolve(__dirname, '../../../database/init/02_indexes.sql'),
      'utf8'
    );
    await pool.query(schemaSql);
    await pool.query(idxSql);

    await pool.query(
      `INSERT INTO claims (claim_id, account_id, funder_id, provider_id, billing_code, claim_amount, claim_status, submission_date)
       VALUES ('CLM-P3-001', 'ACC-001', 'FND-001', 'PRV-001', 'CPT-100', 250.00, 'PAID', '2026-01-10')
       ON CONFLICT (claim_id) DO NOTHING`
    );
    await pool.query(
      `INSERT INTO payments (payment_id, claim_id, payment_amount, payment_status, payment_date)
       VALUES ('PAY-P3-001', 'CLM-P3-001', 250.00, 'COMPLETED', '2026-01-11')
       ON CONFLICT (payment_id) DO NOTHING`
    );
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

  it('1. Database: runs ordered migrations idempotently, rolls back failed migration cleanly, preserves Billing tables, and enforces schema constraints', async () => {
    const expectedMigrationCount = listMigrationFiles().length;
    assert.ok(expectedMigrationCount >= 3, 'Expected at least 3 versioned migrations');

    // Fresh migration run
    const first = await runMigrations({ pool });
    assert.equal(first.applied.length, expectedMigrationCount);
    assert.equal(first.skipped.length, 0);
    assert.equal(first.validation.valid, true);

    // Repeated migration is completely idempotent
    const second = await runMigrations({ pool });
    assert.equal(second.applied.length, 0);
    assert.equal(second.skipped.length, expectedMigrationCount);
    assert.equal(second.validation.valid, true);

    // Interrupted/failing migration rolls back transaction cleanly
    const badMigDir = path.join(tempRoot, 'bad-migrations');
    fs.mkdirSync(badMigDir, { recursive: true });
    for (const f of fs.readdirSync(path.resolve(__dirname, '../../../database/migrations'))) {
      fs.copyFileSync(
        path.resolve(__dirname, '../../../database/migrations', f),
        path.join(badMigDir, f)
      );
    }
    fs.writeFileSync(
      path.join(badMigDir, '999_broken_migration.sql'),
      'CREATE TABLE perf_should_rollback (id INT); INVALID SQL SYNTAX HERE;',
      'utf8'
    );
    await assert.rejects(() => runMigrations({ pool, migrationsDir: badMigDir }), /999_broken_migration/);

    const rolledBackCheck = await pool.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'perf_should_rollback'`
    );
    assert.equal(rolledBackCheck.rows.length, 0, 'Failed migration DDL must be rolled back completely');

    // Existing synthetic Billing tables & data remain completely unchanged
    const claimRow = await pool.query(`SELECT claim_id, claim_amount FROM claims WHERE claim_id = 'CLM-P3-001'`);
    const payRow = await pool.query(`SELECT payment_id, payment_amount FROM payments WHERE payment_id = 'PAY-P3-001'`);
    assert.equal(claimRow.rows.length, 1);
    assert.equal(payRow.rows.length, 1);

    // Structural DB guard rejects plaintext credentials in perf_application_credentials
    await assert.rejects(
      () =>
        pool.query(
          `INSERT INTO perf_application_credentials (application_id, environment_id, header_name, storage_mode, encrypted_payload)
           VALUES ('sample-billing', 'sample-billing-default', 'Authorization', 'aes-256-gcm', '{"plaintext":"oops"}'::jsonb)`
        ),
      /chk_perf_creds_no_plaintext/
    );

    // Append-only audit trigger rejects UPDATE and unapproved DELETE
    await pool.query(
      `INSERT INTO perf_audit_events (event_uid, actor, action, outcome) VALUES ('evt_append_1', 'tester', 'TEST_ACTION', 'allowed')`
    );
    await assert.rejects(
      () => pool.query(`UPDATE perf_audit_events SET outcome = 'tampered' WHERE event_uid = 'evt_append_1'`),
      /append-only/i
    );
    await assert.rejects(
      () => pool.query(`DELETE FROM perf_audit_events WHERE event_uid = 'evt_append_1'`),
      /append-only/i
    );

    const statusList = await getMigrationStatus({ pool });
    assert.equal(statusList.length, expectedMigrationCount);
    assert.ok(statusList.every((m) => m.applied && m.checksumMatch));

    const schemaVal = await validateSchema(pool);
    assert.equal(schemaVal.valid, true);

    setDbPersistenceEnabled(true);
  });

  it('2. Config Migration: imports reports/app-targets.json idempotently, preserves encrypted secrets, retains backup, and rejects unauthorized targets', async () => {
    const legacyPath = path.join(tempRoot, 'app-targets.json');
    const encryptedHeaders = appConfigService.serializeHeadersForStorage({
      Authorization: 'Bearer legacy_encrypted_secret_777',
      'X-Client': 'pedp-qa',
    });

    fs.writeFileSync(
      legacyPath,
      JSON.stringify([
        {
          id: 'legacy-qa-billing',
          name: 'Legacy QA Billing',
          description: 'Migrated from JSON',
          baseUrl: 'http://10.20.1.50:8080',
          healthPath: '/health',
          headers: encryptedHeaders,
          endpoints: [{ label: 'GET /health', method: 'GET', path: '/health', weight: 100 }],
        },
        {
          id: 'evil-metadata-app',
          name: 'Blocked Metadata Target',
          baseUrl: 'http://169.254.169.254',
          healthPath: '/latest/meta-data/',
          headers: {},
          endpoints: [{ label: 'GET /', method: 'GET', path: '/', weight: 100 }],
        },
      ]),
      'utf8'
    );

    const firstImport = await migrateLegacyAppTargetsToPostgres({ sourcePath: legacyPath, pool });
    assert.equal(firstImport.imported.length, 1);
    assert.equal(firstImport.imported[0].id, 'legacy-qa-billing');
    assert.equal(firstImport.rejectedUnauthorized.length, 1);
    assert.equal(firstImport.rejectedUnauthorized[0].id, 'evil-metadata-app');
    assert.ok(firstImport.backupPath && fs.existsSync(firstImport.backupPath), 'Backup must be created');
    assert.equal(fs.existsSync(legacyPath), true, 'Original app-targets.json must NOT be deleted');

    // Second run must be idempotent
    const secondImport = await migrateLegacyAppTargetsToPostgres({ sourcePath: legacyPath, pool });
    assert.equal(secondImport.imported.length, 0);
    assert.equal(secondImport.skippedDuplicates.length, 1);

    // Verify encrypted envelope preserved in DB with ZERO plaintext secret
    const credRows = await pool.query(
      `SELECT storage_mode, encrypted_payload FROM perf_application_credentials WHERE application_id = 'legacy-qa-billing'`
    );
    assert.equal(credRows.rows.length, 1);
    assert.equal(credRows.rows[0].storage_mode, 'aes-256-gcm');
    assert.equal(credRows.rows[0].encrypted_payload.__enc, 'v1');
    assert.ok(!JSON.stringify(credRows.rows[0]).includes('legacy_encrypted_secret_777'));
  });

  it('3. Queue: enforces FIFO ordering, transactional multi-instance SKIP LOCKED claims, concurrency limits, duplicate idempotency protection, cancellation, and expired leases', async () => {
    const mkRun = (id) => ({
      runId: id,
      applicationName: 'Sample Billing API (Built-In)',
      scenario: 'smoke',
      testType: 'smoke',
      planFile: 'smoke-test.jmx',
      target: 'http://127.0.0.1:3001',
      config: { users: 2, rampUp: 1, duration: 5, thinkTimeMs: 100 },
      stateHistory: [{ from: null, to: 'QUEUED', at: new Date().toISOString() }],
    });

    // Enqueue 3 FIFO runs + duplicate idempotency check
    const e1 = await runQueueRepository.enqueueRun(
      {
        runRecord: mkRun('fifo-run-1'),
        applicationId: 'sample-billing',
        environmentId: 'sample-billing-default',
        idempotencyKey: 'idem-key-1',
      },
      { pool }
    );
    assert.equal(e1.queuePosition, 1);

    await assert.rejects(
      () =>
        runQueueRepository.enqueueRun(
          {
            runRecord: mkRun('fifo-run-1-dup'),
            applicationId: 'sample-billing',
            environmentId: 'sample-billing-default',
            idempotencyKey: 'idem-key-1',
          },
          { pool }
        ),
      /Duplicate run submission/
    );

    const e2 = await runQueueRepository.enqueueRun(
      { runRecord: mkRun('fifo-run-2'), applicationId: 'sample-billing', environmentId: 'sample-billing-default' },
      { pool }
    );
    const e3 = await runQueueRepository.enqueueRun(
      { runRecord: mkRun('fifo-run-3'), applicationId: 'sample-billing', environmentId: 'sample-billing-default' },
      { pool }
    );
    assert.equal(e2.queuePosition, 2);
    assert.equal(e3.queuePosition, 3);

    // Cancel fifo-run-3 while queued
    const wasCancelled = await runQueueRepository.cancelQueuedRun('fifo-run-3', { pool });
    assert.equal(wasCancelled, true);

    // Simultaneous claims from 4 competing backend instances with maxConcurrentRuns = 2
    const claims = await Promise.all([
      runQueueRepository.claimNextQueuedRun({ workerId: 'backend-a', maxConcurrentRuns: 2, leaseDurationMs: 30000 }, { pool }),
      runQueueRepository.claimNextQueuedRun({ workerId: 'backend-b', maxConcurrentRuns: 2, leaseDurationMs: 30000 }, { pool }),
      runQueueRepository.claimNextQueuedRun({ workerId: 'backend-c', maxConcurrentRuns: 2, leaseDurationMs: 30000 }, { pool }),
      runQueueRepository.claimNextQueuedRun({ workerId: 'backend-d', maxConcurrentRuns: 2, leaseDurationMs: 30000 }, { pool }),
    ]);

    const won = claims.filter(Boolean);
    assert.equal(won.length, 2, 'Exactly 2 workers may win claims under maxConcurrentRuns=2');
    const claimedIds = won.map((c) => c.runId);
    assert.deepEqual(claimedIds.sort(), ['fifo-run-1', 'fifo-run-2']);
    assert.equal(new Set(claimedIds).size, 2, 'Zero duplicate claims permitted');

    // Release both cleanly
    for (const c of won) {
      await runQueueRepository.finalizeRun(
        { runId: c.runId, status: 'FAILED', runRecord: { error: 'test release', stateHistory: [] } },
        { pool }
      );
    }

    // Strict FIFO verification with maxConcurrentRuns = 1
    await runQueueRepository.enqueueRun(
      { runRecord: mkRun('strict-fifo-a'), applicationId: 'sample-billing', environmentId: 'sample-billing-default', maxRetries: 1 },
      { pool }
    );
    await runQueueRepository.enqueueRun(
      { runRecord: mkRun('strict-fifo-b'), applicationId: 'sample-billing', environmentId: 'sample-billing-default', maxRetries: 1 },
      { pool }
    );

    const firstClaim = await runQueueRepository.claimNextQueuedRun({ workerId: 'w1', maxConcurrentRuns: 1 }, { pool });
    assert.equal(firstClaim.runId, 'strict-fifo-a');

    // Concurrency limit = 1 must block second claim while first is active
    const blockedClaim = await runQueueRepository.claimNextQueuedRun({ workerId: 'w2', maxConcurrentRuns: 1 }, { pool });
    assert.equal(blockedClaim, null);

    // Pre-launch expired lease (execution_started = FALSE, max_retries = 1) safely re-queues
    await pool.query(
      `UPDATE perf_execution_queue SET lease_expires_at = NOW() - INTERVAL '10 seconds' WHERE run_id = 'strict-fifo-a'`
    );
    const leaseRes1 = await runQueueRepository.releaseExpiredLeases({ pool });
    assert.deepEqual(leaseRes1.requeued, ['strict-fifo-a']);

    // Claim again, mark execution_started = TRUE, expire lease -> NEVER re-queued!
    const reClaim = await runQueueRepository.claimNextQueuedRun({ workerId: 'w1', maxConcurrentRuns: 1 }, { pool });
    assert.equal(reClaim.runId, 'strict-fifo-a');
    await runQueueRepository.markRunProcessStarted(
      { runId: 'strict-fifo-a', workerId: 'w1', pid: 55111, processFingerprint: 'strict-fifo-a' },
      { pool }
    );
    await pool.query(
      `UPDATE perf_execution_queue SET lease_expires_at = NOW() - INTERVAL '10 seconds' WHERE run_id = 'strict-fifo-a'`
    );
    const leaseRes2 = await runQueueRepository.releaseExpiredLeases({ pool });
    assert.equal(leaseRes2.requeued.length, 0);
    assert.equal(leaseRes2.expiredAmbiguous.length, 1);
    assert.equal(leaseRes2.expiredAmbiguous[0].runId, 'strict-fifo-a');

    // Clean up remaining test queue entries
    await runQueueRepository.cancelQueuedRun('strict-fifo-b', { pool });
    await runQueueRepository.finalizeRun(
      { runId: 'strict-fifo-a', status: 'FAILED', runRecord: { error: 'lease expired', stateHistory: [] } },
      { pool }
    );
  });

  it('4. Crash Recovery: terminates verified orphan JMeter PID, respects PID reuse protection, reconciles ambiguous runs as FAILED (no auto-replay), and resumes queued work', async () => {
    const mkRun = (id) => ({
      runId: id,
      applicationName: 'Sample Billing API (Built-In)',
      scenario: 'load',
      testType: 'load',
      planFile: 'load-test.jmx',
      target: 'http://127.0.0.1:3001',
      config: { users: 5, rampUp: 1, duration: 10, thinkTimeMs: 100 },
      stateHistory: [{ from: null, to: 'QUEUED', at: new Date().toISOString() }],
    });

    // A) Verified live orphaned JMeter JVM + temp secret file
    await runQueueRepository.enqueueRun(
      { runRecord: mkRun('crash-orphan-live'), applicationId: 'sample-billing', environmentId: 'sample-billing-default' },
      { pool }
    );
    await runQueueRepository.claimNextQueuedRun({ workerId: 'crashed-w1', maxConcurrentRuns: 10 }, { pool });
    await runQueueRepository.markRunProcessStarted(
      { runId: 'crash-orphan-live', workerId: 'crashed-w1', pid: 77771, processFingerprint: 'crash-orphan-live', egressProxyPort: 59111 },
      { pool }
    );
    const orphanDir = path.join(tempResultsDir, 'crash-orphan-live');
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, '.pedp-secrets-crash-orphan-live.properties'), 'SECRET=1', 'utf8');
    fs.writeFileSync(path.join(orphanDir, '.pedp-pid-crash-orphan-live.json'), JSON.stringify({ runId: 'crash-orphan-live', pid: 77771 }), 'utf8');

    // B) PID reused by unrelated OS process (must NOT be killed!)
    await runQueueRepository.enqueueRun(
      { runRecord: mkRun('crash-pid-reused'), applicationId: 'sample-billing', environmentId: 'sample-billing-default' },
      { pool }
    );
    await runQueueRepository.claimNextQueuedRun({ workerId: 'crashed-w1', maxConcurrentRuns: 10 }, { pool });
    await runQueueRepository.markRunProcessStarted(
      { runId: 'crash-pid-reused', workerId: 'crashed-w1', pid: 77772, processFingerprint: 'crash-pid-reused' },
      { pool }
    );

    // C) Ambiguous crashed run with partial JTL and dead process (must NOT auto-replay!)
    await runQueueRepository.enqueueRun(
      { runRecord: mkRun('crash-ambiguous-jtl'), applicationId: 'sample-billing', environmentId: 'sample-billing-default' },
      { pool }
    );
    await runQueueRepository.claimNextQueuedRun({ workerId: 'crashed-w1', maxConcurrentRuns: 10 }, { pool });
    await runQueueRepository.markRunProcessStarted(
      { runId: 'crash-ambiguous-jtl', workerId: 'crashed-w1', pid: 77773, processFingerprint: 'crash-ambiguous-jtl' },
      { pool }
    );
    const ambDir = path.join(tempResultsDir, 'crash-ambiguous-jtl');
    fs.mkdirSync(ambDir, { recursive: true });
    fs.writeFileSync(path.join(ambDir, 'results.jtl'), `${VALID_JTL}\n`, 'utf8');

    // D) Queued run waiting prior to restart (MUST remain QUEUED and eligible to resume!)
    await runQueueRepository.enqueueRun(
      { runRecord: mkRun('crash-queued-resume'), applicationId: 'sample-billing', environmentId: 'sample-billing-default' },
      { pool }
    );

    const killedPids = [];
    const recovery = await reconcileOnStartup({
      pool,
      resultsDir: tempResultsDir,
      isPidAlive: (pid) => pid === 77771 || pid === 77772,
      inspectProcessCommandLine: (pid) => {
        if (pid === 77771) {
          return 'java -jar ApacheJMeter.jar -n -l /results/crash-orphan-live/results.jtl';
        }
        if (pid === 77772) {
          return '/usr/sbin/nginx -g daemon off;';
        }
        return null;
      },
      terminatePid: (pid) => {
        killedPids.push(pid);
        return true;
      },
    });

    assert.deepEqual(killedPids, [77771], 'ONLY verified orphan JMeter PID 77771 may be killed; reused PID 77772 must NOT be killed');
    assert.equal(recovery.orphansTerminated.length, 1);
    assert.equal(recovery.pidReuseDetected.length, 1);
    assert.equal(recovery.pidReuseDetected[0].runId, 'crash-pid-reused');
    assert.deepEqual(recovery.eligibleQueuedRuns, ['crash-queued-resume']);
    assert.equal(fs.existsSync(path.join(orphanDir, '.pedp-secrets-crash-orphan-live.properties')), false);

    // Check DB state of all 4 runs
    const rOrphan = await runQueueRepository.getRunById('crash-orphan-live', { pool });
    const rReused = await runQueueRepository.getRunById('crash-pid-reused', { pool });
    const rAmbig = await runQueueRepository.getRunById('crash-ambiguous-jtl', { pool });
    const rQueued = await runQueueRepository.getRunById('crash-queued-resume', { pool });

    assert.equal(rOrphan.status, 'FAILED');
    assert.equal(rOrphan.recoveryStatus, 'ORPHAN_TERMINATED');
    assert.equal(rReused.status, 'FAILED');
    assert.equal(rReused.recoveryStatus, 'INTERRUPTED_PID_REUSED');
    assert.equal(rAmbig.status, 'FAILED');
    assert.equal(rAmbig.recoveryStatus, 'INTERRUPTED_PROCESS_EXITED');
    assert.equal(rAmbig.dataQualityStatus, 'partial');
    assert.equal(rQueued.status, 'QUEUED', 'Unstarted queued run survives restart ready to resume');

    await runQueueRepository.cancelQueuedRun('crash-queued-resume', { pool });
  });

  it('5. Persistence Across Restart & Retention: apps, environments, runs, audit events, SLA profiles, and versioned baselines survive restart and respect retention guardrails', async () => {
    setWorkerId('p3-integration-worker');
    const secretVal = 'Bearer p3_postgres_super_secret_token_42';

    // Create application + extra staging environment via Express API
    const createAppRes = await request(app)
      .post('/api/apps')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        name: 'Durable Claims Service',
        description: 'P3 multi-env service',
        baseUrl: 'http://127.0.0.1:3001',
        healthPath: '/health',
        headers: { Authorization: secretVal, 'X-Team': 'perf-eng' },
        endpoints: [{ label: 'GET /health', method: 'GET', path: '/health', weight: 100 }],
      });
    assert.equal(createAppRes.status, 201);
    const appId = createAppRes.body.data.id;
    assert.equal(createAppRes.body.data.headers.Authorization, '[REDACTED]');

    const envRes = await request(app)
      .post(`/api/apps/${appId}/environments`)
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        name: 'staging',
        baseUrl: 'http://10.20.2.10:8080',
        healthPath: '/health',
        headers: { Authorization: 'env:STAGING_BEARER_TOKEN' },
      });
    assert.equal(envRes.status, 201);
    assert.equal(envRes.body.data.environments.length, 2);

    // Execute two real durable runs via Express API (mocked JMeter spawn producing valid JTL + HTML report)
    testService.configureExecutorForTesting({
      progressPollMs: 0,
      enableEgressProxy: false,
      spawnImpl: (_cmd, args) => {
        const child = createMockChild(66001);
        const jtlPath = args[args.indexOf('-l') + 1];
        const htmlDir = args[args.indexOf('-o') + 1];
        setImmediate(() => {
          fs.writeFileSync(jtlPath, `${VALID_JTL}\n`, 'utf8');
          fs.mkdirSync(htmlDir, { recursive: true });
          fs.writeFileSync(path.join(htmlDir, 'index.html'), '<html>Dashboard</html>', 'utf8');
          fs.writeFileSync(path.join(htmlDir, 'statistics.json'), JSON.stringify({ Total: { sampleCount: 2 } }), 'utf8');
          child.emit('close', 0, null);
        });
        return child;
      },
    });

    const run1Res = await request(app)
      .post('/api/tests/runs')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({ appId, scenario: 'smoke', users: 2, rampUp: 1, duration: 5 });
    assert.equal(run1Res.status, 202);
    const run1Id = run1Res.body.data.runId;

    // Wait until run1 completes in PostgreSQL
    for (let i = 0; i < 40; i += 1) {
      const r = await runQueueRepository.getRunById(run1Id, { pool });
      if (r && r.status === 'COMPLETED') break;
      await new Promise((res) => setTimeout(res, 50));
    }
    const run1Done = await runQueueRepository.getRunById(run1Id, { pool });
    assert.equal(run1Done.status, 'COMPLETED');

    const run2Res = await request(app)
      .post('/api/tests/runs')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({ appId, scenario: 'smoke', users: 2, rampUp: 1, duration: 5 });
    assert.equal(run2Res.status, 202);
    const run2Id = run2Res.body.data.runId;
    for (let i = 0; i < 40; i += 1) {
      const r = await runQueueRepository.getRunById(run2Id, { pool });
      if (r && r.status === 'COMPLETED') break;
      await new Promise((res) => setTimeout(res, 50));
    }

    // Create persistent SLA profile & promote versioned baseline
    const slaRes = await request(app)
      .post('/api/platform/sla-profiles')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        applicationId: appId,
        environmentId: run1Done.environmentId,
        scenario: 'smoke',
        name: 'Durable Claims Smoke SLA',
        p95LatencyMs: 500,
        maxErrorRatePct: 1.0,
        minThroughputRps: 10,
      });
    assert.equal(slaRes.status, 201);

    const b1Res = await request(app)
      .post('/api/platform/baselines')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({ runId: run1Id, promotionReason: 'Initial v1 baseline' });
    assert.equal(b1Res.status, 201);
    assert.equal(b1Res.body.data.version, 1);

    // Silent overwrite MUST be rejected (409)
    const bSilentRes = await request(app)
      .post('/api/platform/baselines')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({ runId: run2Id, promotionReason: 'Attempt silent replace' });
    assert.equal(bSilentRes.status, 409);

    // Explicit replacement creates v2 while preserving v1 history
    const b2Res = await request(app)
      .post('/api/platform/baselines')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({ runId: run2Id, allowReplace: true, promotionReason: 'Explicit v2 promotion' });
    assert.equal(b2Res.status, 201);
    assert.equal(b2Res.body.data.version, 2);

    // SIMULATE FULL BACKEND RESTART: wipe all in-memory state
    testService.resetStateForTesting();
    appConfigService.resetCacheForTesting();
    resetMemoryAuditLog();

    // Verify ALL platform entities survive restart directly from PostgreSQL
    const appsAfter = await request(app).get('/api/apps');
    const foundApp = appsAfter.body.data.find((a) => a.id === appId);
    assert.ok(foundApp, 'Application must survive restart');
    assert.equal(foundApp.environments.length, 2, 'Environments must survive restart');
    assert.equal(foundApp.headers.Authorization, '[REDACTED]');

    const runAfter = await request(app).get(`/api/tests/runs/${run1Id}`);
    assert.equal(runAfter.status, 200);
    assert.equal(runAfter.body.data.status, 'COMPLETED');

    const slaAfter = await request(app).get(`/api/platform/sla-profiles?applicationId=${appId}`);
    assert.equal(slaAfter.body.total, 1);

    const baseAfter = await request(app).get(`/api/platform/baselines?applicationId=${appId}`);
    assert.equal(baseAfter.body.total, 2, 'Both v1 history and active v2 baseline must survive restart');

    const auditAfter = await queryAuditEvents({ pool, limit: 200 });
    assert.equal(auditAfter.source, 'postgresql');
    assert.ok(auditAfter.total >= 3, 'Audit events must survive restart');

    // Security check: ZERO plaintext secrets anywhere in perf_application_credentials or perf_audit_events
    const rawCreds = await pool.query(`SELECT * FROM perf_application_credentials`);
    const rawAudits = await pool.query(`SELECT * FROM perf_audit_events`);
    assert.ok(!JSON.stringify(rawCreds.rows).includes(secretVal), 'No plaintext secrets in credentials table');
    assert.ok(!JSON.stringify(rawAudits.rows).includes(secretVal), 'No secret leakage in audit table');

    // Retention cleanup: baseline-referenced run1Id & run2Id MUST be protected even if old!
    await pool.query(
      `UPDATE perf_runs SET completed_at = NOW() - INTERVAL '200 days', created_at = NOW() - INTERVAL '200 days' WHERE run_id = $1`,
      [run1Id]
    );
    const retention = await runRetentionCleanup({
      pool,
      resultsDir: tempResultsDir,
      overrides: { completedMetadataDays: 30, artifactDays: 30, allowAuditPurge: false },
    });
    assert.ok(retention.protectedBaselineRunIds.includes(run1Id));
    assert.equal(
      retention.runMetadataPurged.some((r) => r.runId === run1Id),
      false,
      'Baseline-referenced run must NEVER be purged by retention'
    );
    assert.equal(
      retention.artifactsPurged.some((r) => r.runId === run1Id),
      false,
      'Baseline-referenced artifacts must NEVER be purged without explicit policy'
    );
    assert.equal(retention.auditEventsPurged, 0, 'Audit events must never be deleted silently');

    // Non-baseline expired run: artifacts and metadata ARE purged according to policy
    await runQueueRepository.enqueueRun(
      {
        runRecord: {
          runId: 'expired-nonbaseline-run',
          applicationName: 'Sample Billing API (Built-In)',
          scenario: 'smoke',
          testType: 'smoke',
          planFile: 'smoke-test.jmx',
          target: 'http://127.0.0.1:3001',
          config: { users: 1, rampUp: 1, duration: 5 },
          stateHistory: [],
        },
        applicationId: 'sample-billing',
        environmentId: 'sample-billing-default',
      },
      { pool }
    );
    await runQueueRepository.finalizeRun(
      {
        runId: 'expired-nonbaseline-run',
        status: 'FAILED',
        runRecord: { error: 'old failed run', stateHistory: [] },
      },
      { pool }
    );
    const oldDir = path.join(tempResultsDir, 'expired-nonbaseline-run');
    fs.mkdirSync(oldDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, 'results.jtl'), `${VALID_JTL}\n`, 'utf8');
    await pool.query(
      `UPDATE perf_runs SET completed_at = NOW() - INTERVAL '120 days', created_at = NOW() - INTERVAL '120 days' WHERE run_id = 'expired-nonbaseline-run'`
    );

    const retention2 = await runRetentionCleanup({
      pool,
      resultsDir: tempResultsDir,
      overrides: { failedCancelledMetadataDays: 30, artifactDays: 30, allowAuditPurge: false },
    });
    assert.ok(retention2.artifactsPurged.some((r) => r.runId === 'expired-nonbaseline-run'));
    assert.ok(retention2.runMetadataPurged.some((r) => r.runId === 'expired-nonbaseline-run'));
    assert.equal(fs.existsSync(path.join(oldDir, 'results.jtl')), false);
    assert.equal(await runQueueRepository.getRunById('expired-nonbaseline-run', { pool }), null);
  });
});
