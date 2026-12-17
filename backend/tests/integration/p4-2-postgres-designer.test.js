/**
 * PEDP P4.2 — Real PostgreSQL 16 Journey Versioning, Dataset Metadata/Storage,
 * Concurrency, Transaction Rollback, FK Protection & Execution Queue Integration Tests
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
const { runMigrations, validateSchema, listMigrationFiles } = require('../../src/db/migrate');
const { setDbPersistenceEnabled, setWorkerId } = require('../../src/persistence/persistenceState');
const runQueueRepository = require('../../src/persistence/runQueueRepository');
const datasetRepository = require('../../src/persistence/datasetRepository');
const appConfigService = require('../../src/services/appConfigService');
const testService = require('../../src/services/testExecutionService');

const ADMIN_TOKEN = config.security.adminApiToken;

const PG_CONFIG = {
  host: process.env.PEDP_TEST_PG_HOST || '127.0.0.1',
  port: Number(process.env.PEDP_TEST_PG_PORT || process.env.POSTGRES_PORT || 5439),
  database: process.env.PEDP_TEST_PG_DB || 'pedp_p42_test',
  user: process.env.PEDP_TEST_PG_USER || 'pedp_user',
  password: process.env.PEDP_TEST_PG_PASSWORD || 'pedp_local_dev_password',
  max: 15,
  connectionTimeoutMillis: 3000,
};

const VALID_JTL = [
  'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads',
  '1767261600000,22,GET /api/claims,200,OK,vu-1,text,true,,512,64,2,2',
  '1767261601000,28,GET /api/claims,200,OK,vu-1,text,true,,512,64,2,2',
].join('\n');

function createMockChild(pid = 65201) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => true;
  return child;
}

describe('P4.2 Real PostgreSQL 16 Journey, Dataset, Immutability, FK & Compiled Queue Integration', () => {
  let pool;
  let tempRoot;
  let tempResultsDir;
  let tempDatasetDir;
  let savedEnv = {};

  const ENV_KEYS = [
    'JMETER_RESULTS_DIR',
    'PEDP_DATASET_STORAGE_DIR',
    'PEDP_ALLOWED_PRIVATE_CIDRS',
    'PEDP_ALLOWED_TARGET_HOSTS',
    'PEDP_MAX_VUS',
    'PEDP_MAX_RPS',
  ];

  before(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pedp-p42-pg-'));
    tempResultsDir = path.join(tempRoot, 'results');
    tempDatasetDir = path.join(tempRoot, 'datasets');
    fs.mkdirSync(tempResultsDir, { recursive: true });
    fs.mkdirSync(tempDatasetDir, { recursive: true });

    process.env.JMETER_RESULTS_DIR = tempResultsDir;
    process.env.PEDP_DATASET_STORAGE_DIR = tempDatasetDir;
    process.env.PEDP_ALLOWED_PRIVATE_CIDRS = '127.0.0.1/32,10.20.0.0/16';
    process.env.PEDP_ALLOWED_TARGET_HOSTS = 'qa.staging.internal';
    process.env.PEDP_MAX_VUS = '200';
    process.env.PEDP_MAX_RPS = '500';

    pool = new Pool(PG_CONFIG);
    await pool.query('SELECT 1');
    db.setPool(pool);

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../../../database/init/01_schema.sql'), 'utf8');
    const idxSql = fs.readFileSync(path.resolve(__dirname, '../../../database/init/02_indexes.sql'), 'utf8');
    await pool.query(schemaSql);
    await pool.query(idxSql);

    const mig = await runMigrations({ pool });
    assert.equal(mig.validation.valid, true);
    assert.equal(mig.applied.length, listMigrationFiles().length);
    assert.equal((await validateSchema(pool)).valid, true);

    setDbPersistenceEnabled(true);
    setWorkerId('pedp-p42-pg-worker');
  });

  after(async () => {
    testService.resetStateForTesting();
    setDbPersistenceEnabled(false);
    if (pool) await db.closePool();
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

  it('1. Journey API: CRUD, immutable versioning on PUT/POST versions, validation endpoint, and DB immutability trigger enforcement', async () => {
    const createRes = await request(app)
      .post('/api/journeys')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        journeyId: 'billing-e2e-journey',
        name: 'Billing E2E Journey',
        applicationId: 'sample-billing',
        environmentId: 'sample-billing-default',
        steps: [
          { stepKey: 'health', name: 'Health', executionOrder: 1, stepType: 'http_request', httpMethod: 'GET', requestPath: '/health', expectedStatusCodes: [200] },
        ],
      });
    assert.equal(createRes.statusCode, 201);
    assert.equal(createRes.body.data.versionNumber, 1);
    const v1DbId = createRes.body.data.dbId;

    // PUT creates immutable v2 with correlation + think time
    const putRes = await request(app)
      .put('/api/journeys/billing-e2e-journey')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        name: 'Billing E2E Journey V2',
        steps: [
          {
            stepKey: 'list',
            name: 'List Claims',
            executionOrder: 1,
            stepType: 'http_request',
            httpMethod: 'GET',
            requestPath: '/api/claims',
            queryParams: { limit: '5' },
            expectedStatusCodes: [200],
            extractors: [{ source: 'json_path', expression: '$.data[0].claimId', variableName: 'firstClaimId', required: true }],
          },
          { stepKey: 'pause', name: 'Think', executionOrder: 2, stepType: 'think_time', thinkTimeMs: 200 },
          {
            stepKey: 'detail',
            name: 'Get Claim',
            executionOrder: 3,
            stepType: 'http_request',
            httpMethod: 'GET',
            requestPath: '/api/claims/{{firstClaimId}}',
            expectedStatusCodes: [200],
          },
        ],
      });
    assert.equal(putRes.statusCode, 201);
    assert.equal(putRes.body.data.versionNumber, 2);
    assert.equal(putRes.body.data.steps.length, 3);

    // List versions -> v2, v1 preserved
    const versionsRes = await request(app).get('/api/journeys/billing-e2e-journey/versions');
    assert.equal(versionsRes.statusCode, 200);
    assert.deepEqual(versionsRes.body.data.map((j) => j.versionNumber), [2, 1]);

    // DB immutability triggers block direct SQL mutation of journey or steps!
    await assert.rejects(
      () => pool.query(`UPDATE perf_journeys SET name = 'Tampered' WHERE id = $1`, [v1DbId]),
      /immutable/i
    );
    await assert.rejects(
      () => pool.query(`UPDATE perf_journey_steps SET request_path = '/evil' WHERE journey_id = $1`, [v1DbId]),
      /immutable/i
    );
  });

  it('2. Concurrent journey version creation stays consistent via PostgreSQL advisory lock', async () => {
    const [vA, vB] = await Promise.all([
      request(app)
        .post('/api/journeys/billing-e2e-journey/versions')
        .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
        .send({
          name: 'Concurrent V-A',
          steps: [{ stepKey: 'h1', name: 'Health A', stepType: 'http_request', httpMethod: 'GET', requestPath: '/health' }],
        }),
      request(app)
        .post('/api/journeys/billing-e2e-journey/versions')
        .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
        .send({
          name: 'Concurrent V-B',
          steps: [{ stepKey: 'h2', name: 'Health B', stepType: 'http_request', httpMethod: 'GET', requestPath: '/health' }],
        }),
    ]);
    assert.equal(vA.statusCode, 201);
    assert.equal(vB.statusCode, 201);
    assert.deepEqual([vA.body.data.versionNumber, vB.body.data.versionNumber].sort(), [3, 4]);

    const latestCnt = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM perf_journeys WHERE journey_key = 'billing-e2e-journey' AND is_latest = TRUE AND deleted_at IS NULL`
    );
    assert.equal(latestCnt.rows[0].cnt, 1);
  });

  it('3. Dataset API: uploads CSV to controlled storage without exposing local paths, validates SHA-256, and detects on-disk tampering', async () => {
    const upRes = await request(app)
      .post('/api/datasets')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        datasetId: 'billing-claims-csv',
        name: 'Billing Claims CSV',
        applicationId: 'sample-billing',
        environmentId: 'sample-billing-default',
        allocationMode: 'sequential',
        exhaustionPolicy: 'stop_thread',
        content: 'claimId,paymentAmount\nCLM-100,150.00\nCLM-101,275.50\n',
      });
    assert.equal(upRes.statusCode, 201);
    assert.equal(upRes.body.data.rowCount, 2);
    assert.deepEqual(upRes.body.data.columns, ['claimId', 'paymentAmount']);
    assert.equal(upRes.body.data.storagePath, undefined, 'Local filesystem path must NEVER be exposed to API clients');
    assert.equal(upRes.body.data.storageKey, undefined, 'Storage key must NEVER be exposed to API clients');

    const valRes = await request(app)
      .post('/api/datasets/billing-claims-csv/validate')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({ applicationId: 'sample-billing' });
    assert.equal(valRes.statusCode, 200);
    assert.equal(valRes.body.valid, true);
    assert.equal(valRes.body.resolvedPath, undefined, 'Validate endpoint must never leak filesystem path');

    // Tamper file on disk -> integrity check MUST fail
    const internal = await datasetRepository.getDatasetByKeyInternal('billing-claims-csv', { pool });
    const fileOnDisk = path.join(tempDatasetDir, internal.storageKey);
    const originalBytes = fs.readFileSync(fileOnDisk);
    fs.writeFileSync(fileOnDisk, 'claimId,paymentAmount\nTAMPERED,999\n', 'utf8');

    const tamperedRes = await request(app)
      .post('/api/datasets/billing-claims-csv/validate')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({ applicationId: 'sample-billing' });
    assert.equal(tamperedRes.statusCode, 400);
    assert.equal(tamperedRes.body.valid, false);

    // Restore original clean bytes
    fs.writeFileSync(fileOnDisk, originalBytes);
  });

  it('4. Transaction rollback leaves zero orphan journey rows when step insertion fails', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const jRes = await client.query(
        `INSERT INTO perf_journeys (journey_key, version_number, is_latest, application_id, name, weight)
         VALUES ('tx-rollback-jrn', 1, TRUE, 'sample-billing', 'Should Rollback', 100) RETURNING id`
      );
      await assert.rejects(
        () =>
          client.query(
            `INSERT INTO perf_journey_steps (journey_id, step_key, name, execution_order, step_type)
             VALUES ($1, 'bad', 'Shell', 1, 'shell')`,
            [jRes.rows[0].id]
          ),
        /check constraint/i
      );
      await client.query('ROLLBACK');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    const orphan = await pool.query(`SELECT id FROM perf_journeys WHERE journey_key = 'tx-rollback-jrn'`);
    assert.equal(orphan.rows.length, 0);
  });

  it('5. Compiled execution preserves workload + journey + dataset versions on perf_runs and enforces FK ON DELETE RESTRICT protection', async () => {
    const wlRes = await request(app)
      .post('/api/workloads')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        workloadId: 'compiled-queue-wl',
        name: 'Compiled Queue Workload',
        applicationId: 'sample-billing',
        environmentId: 'sample-billing-default',
        pattern: 'smoke',
        loadModel: 'vu',
        virtualUsers: 2,
        durationSeconds: 10,
        rampUpSeconds: 1,
      });
    assert.equal(wlRes.statusCode, 201);

    // Verify Execution Preview against persisted workload + journey + dataset
    const prevRes = await request(app)
      .post('/api/workloads/preview')
      .send({
        applicationId: 'sample-billing',
        environmentId: 'sample-billing-default',
        workloadId: 'compiled-queue-wl',
        journeyId: 'billing-e2e-journey',
        journeyVersion: 2,
        datasetId: 'billing-claims-csv',
      });
    assert.equal(prevRes.statusCode, 200);
    assert.equal(prevRes.body.valid, true);
    assert.equal(prevRes.body.preview.dataset.datasetId, 'billing-claims-csv');
    assert.equal(prevRes.body.preview.journey.versionNumber, 2);

    // Submit compiled run via single authoritative testExecutionService
    let capturedJmxPath = null;
    testService.configureExecutorForTesting({
      progressPollMs: 0,
      enableEgressProxy: false,
      spawnImpl: (_cmd, args) => {
        capturedJmxPath = args[args.indexOf('-t') + 1];
        const jtlPath = args[args.indexOf('-l') + 1];
        const htmlDir = args[args.indexOf('-o') + 1];
        const child = createMockChild(65299);
        setImmediate(() => {
          assert.ok(fs.existsSync(capturedJmxPath), 'Compiled JMX file must exist at launch');
          const xml = fs.readFileSync(capturedJmxPath, 'utf8');
          assert.ok(xml.includes('<CSVDataSet '));
          assert.ok(xml.includes('<JSONPostProcessor '));
          fs.writeFileSync(jtlPath, `${VALID_JTL}\n`, 'utf8');
          fs.mkdirSync(htmlDir, { recursive: true });
          fs.writeFileSync(path.join(htmlDir, 'index.html'), '<html>OK</html>', 'utf8');
          fs.writeFileSync(path.join(htmlDir, 'statistics.json'), JSON.stringify({ Total: { sampleCount: 2 } }), 'utf8');
          child.emit('close', 0, null);
        });
        return child;
      },
    });

    const runRes = await request(app)
      .post('/api/tests/runs')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        appId: 'sample-billing',
        environmentId: 'sample-billing-default',
        workloadId: 'compiled-queue-wl',
        workloadVersion: 1,
        journeyId: 'billing-e2e-journey',
        journeyVersion: 2,
        datasetId: 'billing-claims-csv',
      });
    assert.equal(runRes.statusCode, 202);
    const runId = runRes.body.data.runId;

    let finalRun;
    for (let i = 0; i < 40; i += 1) {
      finalRun = await runQueueRepository.getRunById(runId, { pool });
      if (finalRun.status === 'COMPLETED' || finalRun.status === 'FAILED') break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(finalRun.status, 'COMPLETED');
    assert.equal(finalRun.workloadKey, 'compiled-queue-wl');
    assert.equal(finalRun.workloadVersion, 1);
    assert.equal(finalRun.journeyKey, 'billing-e2e-journey');
    assert.equal(finalRun.journeyVersion, 2);
    assert.equal(finalRun.datasetKey, 'billing-claims-csv');
    assert.equal(finalRun.datasetVersion, 1);
    assert.ok(finalRun.datasetChecksumSha256);

    // Physical SQL DELETE of referenced journey or dataset MUST fail via FK ON DELETE RESTRICT!
    await assert.rejects(
      () => pool.query(`DELETE FROM perf_journeys WHERE id = $1`, [finalRun.journeyId]),
      /foreign key constraint|violates foreign key/i
    );
    await assert.rejects(
      () => pool.query(`DELETE FROM perf_datasets WHERE id = $1`, [finalRun.datasetId]),
      /foreign key constraint|violates foreign key/i
    );

    // Soft-delete dataset succeeds while preserving historical run record
    const delDs = await request(app)
      .delete('/api/datasets/billing-claims-csv')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN);
    assert.equal(delDs.statusCode, 200);
    const histRun = await runQueueRepository.getRunById(runId, { pool });
    assert.equal(histRun.datasetKey, 'billing-claims-csv');
  });
});
