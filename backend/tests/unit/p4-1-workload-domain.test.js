/**
 * PEDP P4.1 — Workload Domain Model, Deterministic Validation, Policies, Journey & Execution Contract Unit Tests
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const app = require('../../src/app');
const config = require('../../src/config/env');
const {
  WORKLOAD_PATTERNS,
  LOAD_MODELS,
  EXECUTION_ENGINES,
} = require('../../src/workload/workloadTypes');
const {
  getPlatformWorkloadPolicy,
  resolveEffectiveWorkloadPolicy,
} = require('../../src/workload/workloadPolicy');
const {
  validateWorkloadDefinition,
  assertValidWorkloadForTarget,
} = require('../../src/workload/workloadValidator');
const {
  createWorkloadDefinition,
  buildWorkloadFromPredefinedScenario,
} = require('../../src/workload/workloadDefinition');
const {
  validateAndNormalizeJourney,
} = require('../../src/workload/journeyDefinition');
const {
  buildExecutionContract,
  assertValidExecutionContract,
} = require('../../src/workload/executionContract');
const { setDbPersistenceEnabled } = require('../../src/persistence/persistenceState');

const ADMIN_TOKEN = config.security.adminApiToken;

describe('P4.1 Workload Domain Model, Policies, Journeys & Execution Contracts (Unit)', () => {
  const ENV_KEYS = [
    'PEDP_MAX_VUS',
    'PEDP_MAX_RPS',
    'PEDP_MAX_TEST_DURATION_SECONDS',
    'PEDP_MAX_CONCURRENT_RUNS',
    'PEDP_MAX_STAGES',
    'PEDP_ALLOWED_TARGET_HOSTS',
    'PEDP_ALLOWED_PRIVATE_CIDRS',
    'PEDP_ALLOW_PRIVATE_TARGETS',
  ];
  let savedEnv = {};

  beforeEach(() => {
    savedEnv = {};
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    setDbPersistenceEnabled(false);
    process.env.PEDP_MAX_VUS = '200';
    process.env.PEDP_MAX_RPS = '500';
    process.env.PEDP_MAX_TEST_DURATION_SECONDS = '3600';
    process.env.PEDP_MAX_CONCURRENT_RUNS = '1';
    process.env.PEDP_MAX_STAGES = '12';
    process.env.PEDP_ALLOWED_TARGET_HOSTS = 'qa.staging.internal';
    process.env.PEDP_ALLOWED_PRIVATE_CIDRS = '127.0.0.1/32,10.20.0.0/16';
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it('1. Valid VU workload (single-phase and multi-stage sequential) normalizes deterministically and produces stable SHA-256 hash', () => {
    const single = createWorkloadDefinition({
      name: 'Billing Steady Load',
      pattern: WORKLOAD_PATTERNS.LOAD,
      loadModel: LOAD_MODELS.VU_DRIVEN,
      virtualUsers: 40,
      durationSeconds: 180,
      rampUpSeconds: 20,
      warmUpSeconds: 10,
      coolDownSeconds: 10,
      pacingMs: 250,
      thinkTimeMs: 400,
      applicationId: 'sample-billing',
      environmentId: 'sample-billing-default',
    });

    assert.equal(single.definition.loadModel, 'vu');
    assert.equal(single.definition.virtualUsers, 40);
    assert.equal(single.definition.targetRps, null);
    assert.equal(single.definition.stages.length, 0);
    assert.equal(single.definition.totalExecutionDurationSeconds, 200);
    assert.match(single.definition.definitionHash, /^[0-9a-f]{64}$/);
    assert.equal(Object.isFrozen(single.definition), true);

    // Deterministic hash for identical input
    const singleAgain = createWorkloadDefinition({
      name: 'Billing Steady Load',
      pattern: WORKLOAD_PATTERNS.LOAD,
      loadModel: LOAD_MODELS.VU_DRIVEN,
      virtualUsers: 40,
      durationSeconds: 180,
      rampUpSeconds: 20,
      warmUpSeconds: 10,
      coolDownSeconds: 10,
      pacingMs: 250,
      thinkTimeMs: 400,
      applicationId: 'sample-billing',
      environmentId: 'sample-billing-default',
    });
    assert.equal(single.definition.definitionHash, singleAgain.definition.definitionHash);

    // Multi-stage VU stress workload
    const multi = createWorkloadDefinition({
      name: 'Billing Step Stress',
      pattern: WORKLOAD_PATTERNS.STRESS,
      loadModel: LOAD_MODELS.VU_DRIVEN,
      stages: [
        { stageId: 'step-1', name: 'Baseline', durationSeconds: 60, targetVus: 25, rampUpSeconds: 10, executionOrder: 1 },
        { stageId: 'step-2', name: 'Peak', durationSeconds: 120, targetVus: 150, rampUpSeconds: 30, executionOrder: 2, thinkTimeMs: 150 },
        { stageId: 'step-3', name: 'Recovery', durationSeconds: 60, targetVus: 25, rampUpSeconds: 10, executionOrder: 3 },
      ],
    });
    assert.equal(multi.definition.stages.length, 3);
    assert.equal(multi.definition.stages[1].targetVus, 150);
    assert.equal(multi.definition.durationSeconds, 240);
    assert.equal(multi.definition.stages[1].thinkTimeMs, 150);
  });

  it('2. Valid RPS workload (with concurrencyLimit and sequential stages) validates cleanly', () => {
    const rpsWorkload = createWorkloadDefinition({
      name: 'Checkout Target RPS',
      pattern: WORKLOAD_PATTERNS.SPIKE,
      loadModel: LOAD_MODELS.RPS_DRIVEN,
      concurrencyLimit: 100,
      warmUpSeconds: 15,
      coolDownSeconds: 15,
      stages: [
        { stageId: 'normal', name: 'Normal Traffic', durationSeconds: 60, targetRps: 50, rampUpSeconds: 5, executionOrder: 1 },
        { stageId: 'burst', name: 'Spike Burst', durationSeconds: 30, targetRps: 350, rampUpSeconds: 5, executionOrder: 2 },
        { stageId: 'drain', name: 'Post-Spike', durationSeconds: 60, targetRps: 50, rampUpSeconds: 5, executionOrder: 3 },
      ],
    });

    assert.equal(rpsWorkload.definition.loadModel, 'rps');
    assert.equal(rpsWorkload.definition.virtualUsers, null);
    assert.equal(rpsWorkload.definition.concurrencyLimit, 100);
    assert.equal(rpsWorkload.definition.stages.length, 3);
    assert.equal(rpsWorkload.definition.stages[1].targetRps, 350);
    assert.equal(rpsWorkload.definition.durationSeconds, 150);
    assert.equal(rpsWorkload.definition.totalExecutionDurationSeconds, 180);
  });

  it('3. Rejects invalid VU values (0, negative, float, exceeding PEDP_MAX_VUS, non-numeric)', () => {
    for (const badVu of [0, -10, 12.5, 201, 'abc']) {
      const res = validateWorkloadDefinition({
        name: 'Bad VU Workload',
        pattern: 'load',
        loadModel: 'vu',
        virtualUsers: badVu,
        durationSeconds: 60,
      });
      assert.equal(res.valid, false, `Expected VU=${badVu} to be rejected`);
      assert.ok(
        res.errors.some((e) => /virtualUsers|targetVus/i.test(e)),
        `Expected VU error message for ${badVu}, got: ${JSON.stringify(res.errors)}`
      );
    }
  });

  it('4. Rejects invalid RPS values (0, negative, non-finite, exceeding PEDP_MAX_RPS)', () => {
    for (const badRps of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, 501]) {
      const res = validateWorkloadDefinition({
        name: 'Bad RPS Workload',
        pattern: 'load',
        loadModel: 'rps',
        targetRps: badRps,
        durationSeconds: 60,
      });
      assert.equal(res.valid, false, `Expected RPS=${badRps} to be rejected`);
      assert.ok(
        res.errors.some((e) => /targetRps/i.test(e)),
        `Expected targetRps error message for ${badRps}, got: ${JSON.stringify(res.errors)}`
      );
    }
  });

  it('5. Rejects invalid durations, negative ramp-up, and excessive total duration (including warm-up + cool-down)', () => {
    const zeroDur = validateWorkloadDefinition({
      name: 'Zero Duration',
      pattern: 'smoke',
      loadModel: 'vu',
      virtualUsers: 5,
      durationSeconds: 0,
    });
    assert.equal(zeroDur.valid, false);
    assert.ok(zeroDur.errors.some((e) => /durationSeconds/i.test(e)));

    const negRamp = validateWorkloadDefinition({
      name: 'Negative Ramp',
      pattern: 'smoke',
      loadModel: 'vu',
      virtualUsers: 5,
      durationSeconds: 60,
      rampUpSeconds: -5,
    });
    assert.equal(negRamp.valid, false);
    assert.ok(negRamp.errors.some((e) => /rampUpSeconds/i.test(e)));

    // durationSeconds=3550 + warmUp=60 + coolDown=60 = 3670 > 3600
    const excessiveTotal = validateWorkloadDefinition({
      name: 'Excessive Total Duration',
      pattern: 'endurance',
      loadModel: 'vu',
      virtualUsers: 20,
      durationSeconds: 3550,
      warmUpSeconds: 60,
      coolDownSeconds: 60,
    });
    assert.equal(excessiveTotal.valid, false);
    assert.ok(excessiveTotal.errors.some((e) => /total execution duration/i.test(e)));
  });

  it('6. Rejects invalid stage definitions (duplicate IDs, duplicate executionOrder, rampUp > duration, > PEDP_MAX_STAGES, stage sum mismatch)', () => {
    const dupStageId = validateWorkloadDefinition({
      name: 'Dup Stage ID',
      pattern: 'custom',
      loadModel: 'vu',
      stages: [
        { stageId: 'same', name: 'A', durationSeconds: 30, targetVus: 10, executionOrder: 1 },
        { stageId: 'same', name: 'B', durationSeconds: 30, targetVus: 20, executionOrder: 2 },
      ],
    });
    assert.equal(dupStageId.valid, false);
    assert.ok(dupStageId.errors.some((e) => /duplicate stageId/i.test(e)));

    const dupOrder = validateWorkloadDefinition({
      name: 'Dup Order',
      pattern: 'custom',
      loadModel: 'vu',
      stages: [
        { stageId: 's1', name: 'A', durationSeconds: 30, targetVus: 10, executionOrder: 1 },
        { stageId: 's2', name: 'B', durationSeconds: 30, targetVus: 20, executionOrder: 1 },
      ],
    });
    assert.equal(dupOrder.valid, false);
    assert.ok(dupOrder.errors.some((e) => /duplicate executionOrder/i.test(e)));

    const badStageRamp = validateWorkloadDefinition({
      name: 'Stage Ramp Exceeds Duration',
      pattern: 'custom',
      loadModel: 'vu',
      stages: [
        { stageId: 's1', name: 'A', durationSeconds: 30, targetVus: 10, rampUpSeconds: 45, executionOrder: 1 },
      ],
    });
    assert.equal(badStageRamp.valid, false);
    assert.ok(badStageRamp.errors.some((e) => /rampUpSeconds.*cannot exceed.*durationSeconds/i.test(e)));

    const tooManyStages = validateWorkloadDefinition({
      name: 'Too Many Stages',
      pattern: 'custom',
      loadModel: 'vu',
      stages: Array.from({ length: 13 }, (_, idx) => ({
        stageId: `s-${idx + 1}`,
        name: `Stage ${idx + 1}`,
        durationSeconds: 10,
        targetVus: 5,
        executionOrder: idx + 1,
      })),
    });
    assert.equal(tooManyStages.valid, false);
    assert.ok(tooManyStages.errors.some((e) => /stages count/i.test(e)));

    const durationMismatch = validateWorkloadDefinition({
      name: 'Duration Mismatch',
      pattern: 'custom',
      loadModel: 'vu',
      durationSeconds: 120,
      stages: [
        { stageId: 's1', name: 'A', durationSeconds: 30, targetVus: 10, executionOrder: 1 },
        { stageId: 's2', name: 'B', durationSeconds: 30, targetVus: 20, executionOrder: 2 },
      ],
    });
    assert.equal(durationMismatch.valid, false);
    assert.ok(durationMismatch.errors.some((e) => /does not match sum of stage durations/i.test(e)));
  });

  it('7. Rejects conflicting VU/RPS workload configurations and non-executable engines (k6 blocked in P4.1)', () => {
    const bothTopLevel = validateWorkloadDefinition({
      name: 'Conflicting VU and RPS',
      pattern: 'load',
      loadModel: 'vu',
      virtualUsers: 20,
      targetRps: 100,
      durationSeconds: 60,
    });
    assert.equal(bothTopLevel.valid, false);
    assert.ok(bothTopLevel.errors.some((e) => /conflicting workload configuration/i.test(e)));

    const vuWithRpsStage = validateWorkloadDefinition({
      name: 'VU Model With RPS Stage',
      pattern: 'custom',
      loadModel: 'vu',
      stages: [
        { stageId: 's1', name: 'Wrong Target', durationSeconds: 60, targetRps: 50, executionOrder: 1 },
      ],
    });
    assert.equal(vuWithRpsStage.valid, false);
    assert.ok(vuWithRpsStage.errors.some((e) => /targetRps is incompatible with VU-driven workload/i.test(e)));

    const rpsWithVuStage = validateWorkloadDefinition({
      name: 'RPS Model With VU Stage',
      pattern: 'custom',
      loadModel: 'rps',
      stages: [
        { stageId: 's1', name: 'Wrong Target', durationSeconds: 60, targetVus: 25, executionOrder: 1 },
      ],
    });
    assert.equal(rpsWithVuStage.valid, false);
    assert.ok(rpsWithVuStage.errors.some((e) => /targetVus is incompatible with RPS-driven workload/i.test(e)));

    const k6Engine = validateWorkloadDefinition({
      name: 'Future k6 Engine',
      pattern: 'load',
      loadModel: 'vu',
      virtualUsers: 10,
      durationSeconds: 60,
      executionEngine: EXECUTION_ENGINES.K6 || 'k6',
    });
    assert.equal(k6Engine.valid, false);
    assert.ok(k6Engine.errors.some((e) => /not executable in P4\.1/i.test(e)));
  });

  it('8. Enforces environment-level workload restrictions and prevents environments from loosening platform caps', () => {
    const platform = getPlatformWorkloadPolicy();
    assert.equal(platform.maxVus, 200);

    // Environment attempts to raise maxVus to 500 -> clamped down to platform 200; tightens maxRps to 80, maxDuration to 300 & restricts patterns
    const effective = resolveEffectiveWorkloadPolicy({
      environmentPolicy: {
        maxVus: 500,
        maxRps: 80,
        maxTestDurationSeconds: 300,
        allowedPatterns: ['smoke', 'load'],
      },
    });
    assert.equal(effective.maxVus, 200, 'Environment policy must NEVER loosen platform maxVus');
    assert.equal(effective.maxRps, 80);
    assert.equal(effective.maxTestDurationSeconds, 300);
    assert.deepEqual(effective.allowedPatterns, ['smoke', 'load']);

    const disallowedPattern = validateWorkloadDefinition(
      {
        name: 'Stress On Restricted Env',
        pattern: 'stress',
        loadModel: 'vu',
        virtualUsers: 50,
        durationSeconds: 120,
      },
      {
        environmentPolicy: { maxVus: 60, maxTestDurationSeconds: 300, allowedPatterns: ['smoke', 'load'] },
      }
    );
    assert.equal(disallowedPattern.valid, false);
    assert.ok(disallowedPattern.errors.some((e) => /prohibited by environment\/platform workload policy/i.test(e)));

    const exceedsEnvVu = validateWorkloadDefinition(
      {
        name: 'Exceeds Env VUs',
        pattern: 'load',
        loadModel: 'vu',
        virtualUsers: 75,
        durationSeconds: 120,
      },
      {
        environmentPolicy: { maxVus: 50, maxTestDurationSeconds: 300 },
      }
    );
    assert.equal(exceedsEnvVu.valid, false);
    assert.ok(exceedsEnvVu.errors.some((e) => /virtualUsers must be an integer between 1 and 50/i.test(e)));
  });

  it('9. Rejects unauthorized target URLs (cloud metadata, non-allowlisted hosts) deterministically before queue submission', async () => {
    assert.throws(
      () =>
        assertValidWorkloadForTarget(
          {
            name: 'Valid Spec Against Blocked Metadata Target',
            pattern: 'smoke',
            loadModel: 'vu',
            virtualUsers: 5,
            durationSeconds: 30,
          },
          { targetBaseUrl: 'http://169.254.169.254' }
        ),
      (err) => err.statusCode === 403 && /blocked by PEDP security policy/i.test(err.message)
    );

    // Via HTTP POST /api/workloads/validate
    const res = await request(app)
      .post('/api/workloads/validate')
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
      .send({
        name: 'Validation Against Unauthorized Host',
        pattern: 'smoke',
        loadModel: 'vu',
        virtualUsers: 5,
        durationSeconds: 30,
        targetBaseUrl: 'https://evil-unlisted-target.example.com',
      });
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.error.code, 'TargetNotAuthorized');
    assert.match(res.body.error.message, /not authorized|allowlist/i);
  });

  it('10. Validates engine-independent journeys (rejects shell/script steps, target-escaping URLs, and inline secret headers)', () => {
    const validJourney = validateAndNormalizeJourney({
      name: 'Claims Read Journey',
      steps: [
        { stepKey: 'health', name: 'Health Check', stepType: 'http_request', httpMethod: 'GET', requestPath: '/health', executionOrder: 1 },
        { stepKey: 'pause', name: 'User Pause', stepType: 'think_time', thinkTimeMs: 500, executionOrder: 2 },
        { stepKey: 'list-claims', name: 'List Claims', stepType: 'http_request', httpMethod: 'GET', requestPath: '/api/claims', headers: { Accept: 'application/json' }, executionOrder: 3 },
      ],
    });
    assert.equal(validJourney.steps.length, 3);
    assert.ok(validJourney.journeyKey.startsWith('jrn-'));

    // Reject shell / untrusted script step
    assert.throws(
      () =>
        validateAndNormalizeJourney({
          name: 'Malicious Script Journey',
          steps: [{ stepKey: 's1', name: 'Run Shell', stepType: 'shell', command: 'rm -rf /', executionOrder: 1 }],
        }),
      (err) => err.statusCode === 400 && err.details.some((e) => /not allowed/i.test(e))
    );

    // Reject external URL escaping authorized target
    assert.throws(
      () =>
        validateAndNormalizeJourney({
          name: 'SSRF Escape Journey',
          steps: [{ stepKey: 's1', name: 'Escape', stepType: 'http_request', httpMethod: 'GET', requestPath: 'http://169.254.169.254/latest/meta-data', executionOrder: 1 }],
        }),
      (err) => err.statusCode === 400 && err.details.some((e) => /relative path/i.test(e))
    );

    // Reject inline Authorization header in journey definition
    assert.throws(
      () =>
        validateAndNormalizeJourney({
          name: 'Secret Header Journey',
          steps: [{ stepKey: 's1', name: 'Auth Leak', stepType: 'http_request', httpMethod: 'GET', requestPath: '/api/claims', headers: { Authorization: 'Bearer secret123' }, executionOrder: 1 }],
        }),
      (err) => err.statusCode === 400 && err.details.some((e) => /sensitive header/i.test(e))
    );
  });

  it('11. Builds and validates sealed engine-independent ExecutionContract and preserves all 6 predefined scenarios', () => {
    const scenarioDefaults = [
      { id: 'smoke', name: 'Smoke', testType: 'smoke', users: 3, rampUp: 5, duration: 60, thinkTimeMs: 500 },
      { id: 'load', name: 'Load', testType: 'load', users: 50, rampUp: 30, duration: 300, thinkTimeMs: 400 },
      { id: 'stress', name: 'Stress', testType: 'stress', users: 200, rampUp: 60, duration: 360, thinkTimeMs: 200 },
      { id: 'spike', name: 'Spike', testType: 'spike', users: 120, rampUp: 5, duration: 240, thinkTimeMs: 250 },
      { id: 'endurance', name: 'Endurance', testType: 'endurance', users: 30, rampUp: 60, duration: 1800, thinkTimeMs: 1000 },
      { id: 'billing-workflow', name: 'Billing Workflow', testType: 'workflow', users: 40, rampUp: 20, duration: 300, thinkTimeMs: 500 },
    ];

    for (const sc of scenarioDefaults) {
      const built = buildWorkloadFromPredefinedScenario({
        scenario: sc,
        users: sc.users,
        rampUp: sc.rampUp,
        duration: sc.duration,
        thinkTimeMs: sc.thinkTimeMs,
        applicationId: 'sample-billing',
        environmentId: 'sample-billing-default',
      });
      const contract = buildExecutionContract({
        runId: `run-${sc.id}-1`,
        application: { id: 'sample-billing', name: 'Sample Billing API', builtIn: true },
        environment: { id: 'sample-billing-default', name: 'default', baseUrl: 'http://127.0.0.1:4000' },
        workloadDefinition: built.definition,
        workloadVersion: 1,
        effectivePolicy: built.effectivePolicy,
      });

      assertValidExecutionContract(contract);
      assert.equal(contract.engine.name, 'apache-jmeter-5.6.3');
      assert.equal(contract.targetAuthorization.requiresEgressProxy, true);
      assert.equal(contract.targetAuthorization.redirectPolicy, 'block');
      assert.equal(Object.isFrozen(contract), true);
    }

    // Invalid workload throws ValidationError via createWorkloadDefinition
    assert.throws(
      () => createWorkloadDefinition({ name: '', pattern: 'invalid', loadModel: 'vu', virtualUsers: -1, durationSeconds: 0 }),
      (err) => err.statusCode === 400
    );
  });
});
