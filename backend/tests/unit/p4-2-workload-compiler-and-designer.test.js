/**
 * PEDP P4.2 — Journey Validation, Dataset Management, Parameterization, Correlation,
 * JMeter Workload Compiler & Execution Preview Unit Tests
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');

const app = require('../../src/app');
const {
  inspectJourneyDefinition,
  validateAndNormalizeJourney,
} = require('../../src/workload/journeyDefinition');
const {
  parseCsvStrict,
  validateCsvDatasetContent,
  validateDatasetMetadata,
  resolveControlledDatasetPath,
} = require('../../src/workload/datasetManager');
const {
  escapeXml,
  translateTemplateToJMeter,
  validateCompiledJmxXml,
} = require('../../src/workload/compiler/jmeterCompilationValidator');
const { compileExecutionContractToJmx } = require('../../src/workload/compiler/jmeterWorkloadCompiler');
const { createWorkloadDefinition } = require('../../src/workload/workloadDefinition');
const { buildExecutionContract } = require('../../src/workload/executionContract');
const { setDbPersistenceEnabled } = require('../../src/persistence/persistenceState');

describe('P4.2 Journey, Dataset, Correlation & JMeter Workload Compiler (Unit)', () => {
  let tempDir;

  beforeEach(() => {
    setDbPersistenceEnabled(false);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pedp-p42-unit-'));
  });

  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('1. Journey validation supports http_request, think_time, assertion, queryParams, correlation extractors, and blocks scripts/secrets/SSRF', () => {
    const valid = inspectJourneyDefinition({
      name: 'Login & Claim Payment Flow',
      applicationId: 'sample-billing',
      steps: [
        {
          stepKey: 'login',
          name: 'Create Session',
          executionOrder: 1,
          stepType: 'http_request',
          httpMethod: 'POST',
          requestPath: '/api/session',
          payloadTemplate: { user: '{{memberId}}' },
          expectedStatusCodes: [200, 201],
          timeoutMs: 8000,
          extractors: [
            { source: 'json_path', expression: '$.token', variableName: 'sessionToken', required: true },
            { source: 'header', expression: 'X-Trace-Id', variableName: 'traceId', required: false, defaultValue: 'none' },
          ],
          assertions: [
            { type: 'json_path', path: '$.status', expectedValue: 'ok', existsOnly: false },
          ],
        },
        { stepKey: 'pause', name: 'Read Delay', executionOrder: 2, stepType: 'think_time', thinkTimeMs: 250 },
        {
          stepKey: 'get-claim',
          name: 'Fetch Claim',
          executionOrder: 3,
          stepType: 'http_request',
          httpMethod: 'GET',
          requestPath: '/api/claims/{{claimId}}',
          queryParams: { trace: '{{traceId}}' },
          headers: { 'X-Session-Ref': '{{sessionToken}}' },
          expectedStatusCodes: [200],
        },
      ],
    });

    assert.equal(valid.valid, true, `Unexpected errors: ${JSON.stringify(valid.errors)}`);
    assert.deepEqual(valid.referencedParameters.sort(), ['claimId', 'memberId', 'sessionToken', 'traceId']);
    assert.deepEqual(valid.extractedVariables.sort(), ['sessionToken', 'traceId']);
    assert.match(valid.journey.definitionHash, /^[0-9a-f]{64}$/);

    // Reject JMeter Groovy / function injection in path or body
    const groovyInject = inspectJourneyDefinition({
      name: 'Groovy Injection Attempt',
      steps: [
        {
          stepKey: 's1',
          name: 'Inject',
          stepType: 'http_request',
          httpMethod: 'POST',
          requestPath: '/api/claims',
          payloadTemplate: '${__groovy(Runtime.getRuntime().exec("id"))}',
        },
      ],
    });
    assert.equal(groovyInject.valid, false);
    assert.ok(groovyInject.errors.some((e) => /prohibited/i.test(e)));

    // Reject inline Authorization header & external target host
    const unsafe = inspectJourneyDefinition({
      name: 'Unsafe Journey',
      steps: [
        {
          stepKey: 's1',
          name: 'Escape & Secret',
          stepType: 'http_request',
          httpMethod: 'GET',
          requestPath: 'http://169.254.169.254/latest/meta-data',
          headers: { Authorization: 'Bearer leaked_secret_token' },
        },
      ],
    });
    assert.equal(unsafe.valid, false);
    assert.ok(unsafe.errors.some((e) => /relative path/i.test(e)));
    assert.ok(unsafe.errors.some((e) => /sensitive header/i.test(e)));
  });

  it('2. Dataset validation parses quoted CSV, computes SHA-256, enforces limits, and rejects empty/duplicate/formula/binary/traversal inputs', () => {
    const csv = 'claimId,memberId,paymentAmount\nCLM-001,"MEM,001",250.50\nCLM-002,"MEM""002",199.00\n';
    const parsedRows = parseCsvStrict(csv);
    assert.equal(parsedRows.length, 3);
    assert.equal(parsedRows[1][1], 'MEM,001');
    assert.equal(parsedRows[2][1], 'MEM"002');

    const ok = validateCsvDatasetContent(csv);
    assert.equal(ok.valid, true);
    assert.deepEqual(ok.columns, ['claimId', 'memberId', 'paymentAmount']);
    assert.equal(ok.rowCount, 2);
    assert.match(ok.checksumSha256, /^[0-9a-f]{64}$/);

    // Empty dataset (header only)
    assert.equal(validateCsvDatasetContent('claimId,memberId\n').valid, false);
    // Duplicate column
    assert.equal(validateCsvDatasetContent('claimId,claimId\n1,2\n').valid, false);
    // Formula injection (=CMD)
    const formulaRes = validateCsvDatasetContent('claimId,note\nCLM-1,=cmd|calc!A0\n');
    assert.equal(formulaRes.valid, false);
    assert.ok(formulaRes.errors.some((e) => /formula|macro/i.test(e)));
    // Binary NUL bytes
    assert.equal(validateCsvDatasetContent(Buffer.from([0x61, 0x00, 0x62])).valid, false);
    // Row limit exceeded
    const rowLimit = validateCsvDatasetContent('id\n1\n2\n3\n', {
      limits: { storageDir: tempDir, maxBytes: 1024, maxRows: 2, maxColumns: 5 },
    });
    assert.equal(rowLimit.valid, false);

    // Exhaustion policies & default stop_thread (never silent reuse)
    const defaultMeta = validateDatasetMetadata({ name: 'Claims CSV', applicationId: 'sample-billing' });
    assert.equal(defaultMeta.allocationMode, 'sequential');
    assert.equal(defaultMeta.exhaustionPolicy, 'stop_thread');
    assert.equal(defaultMeta.recycleOnEof, false);

    // Path traversal blocked
    assert.throws(
      () => resolveControlledDatasetPath('../../etc/passwd', { limits: { storageDir: tempDir } }),
      (err) => err.statusCode === 400
    );
  });

  it('3. Safe XML escaping & parameter substitution translate {{var}} -> ${var} and reject script injection', () => {
    assert.equal(escapeXml('<tag attr="a&b">\'c\'</tag>'), '&lt;tag attr=&quot;a&amp;b&quot;&gt;&apos;c&apos;&lt;/tag&gt;');
    assert.equal(
      translateTemplateToJMeter('/api/claims/{{claimId}}?amt={{paymentAmount}}'),
      '/api/claims/${claimId}?amt=${paymentAmount}'
    );
    assert.throws(
      () => translateTemplateToJMeter('${__jexl3(1+1)}'),
      (err) => err.statusCode === 400
    );
    assert.throws(
      () => translateTemplateToJMeter('{{bad var name!}}'),
      (err) => err.statusCode === 400
    );
  });

  it('4. Compiles VU-driven multi-stage workload (with warm-up, cool-down, CSV dataset, correlation & XML escaping) into valid JMX with zero secrets', () => {
    const csvPath = path.join(tempDir, 'claims.csv');
    fs.writeFileSync(csvPath, 'claimId,paymentAmount\nCLM-1,100.00\nCLM-2,200.00\n', 'utf8');

    const wl = createWorkloadDefinition({
      name: 'VU Stress <Alpha & Beta>',
      pattern: 'stress',
      loadModel: 'vu',
      warmUpSeconds: 10,
      coolDownSeconds: 10,
      thinkTimeMs: 200,
      stages: [
        { stageId: 'ramp', name: 'Ramp & Steady', durationSeconds: 30, rampUpSeconds: 5, targetVus: 10, executionOrder: 1 },
        { stageId: 'peak', name: 'Peak "Burst"', durationSeconds: 40, rampUpSeconds: 10, targetVus: 25, executionOrder: 2 },
      ],
    });
    const journey = validateAndNormalizeJourney({
      name: 'Billing <Flow>',
      steps: [
        {
          stepKey: 'auth',
          name: 'Get Token & Check',
          executionOrder: 1,
          stepType: 'http_request',
          httpMethod: 'POST',
          requestPath: '/api/session',
          payloadTemplate: { claim: '{{claimId}}' },
          expectedStatusCodes: [200, 201],
          extractors: [
            { source: 'json_path', expression: '$.token', variableName: 'tok', required: true },
            { source: 'header', expression: 'X-Req-Id', variableName: 'reqId', required: false },
          ],
          assertions: [{ type: 'json_path', path: '$.ok', expectedValue: 'true', existsOnly: false }],
        },
        { stepKey: 'think', name: 'Pause', executionOrder: 2, stepType: 'think_time', thinkTimeMs: 150 },
        {
          stepKey: 'pay',
          name: 'Submit Payment',
          executionOrder: 3,
          stepType: 'http_request',
          httpMethod: 'POST',
          requestPath: '/api/payments',
          headers: { 'X-Session-Token': '{{tok}}', 'X-Req-Id': '{{reqId}}' },
          payloadTemplate: { claimId: '{{claimId}}', amount: '{{paymentAmount}}' },
          expectedStatusCodes: [201],
        },
      ],
    });

    const contract = buildExecutionContract({
      runId: 'run-vu-compile-1',
      application: { id: 'sample-billing', name: 'Sample Billing API', builtIn: true },
      environment: { id: 'sample-billing-default', name: 'default', baseUrl: 'http://127.0.0.1:3001' },
      workloadDefinition: wl.definition,
      workloadVersion: 1,
      journeys: [journey],
      effectivePolicy: wl.effectivePolicy,
    });

    const compiled = compileExecutionContractToJmx({
      executionContract: contract,
      journeys: [journey],
      datasets: [
        {
          datasetKey: 'ds-claims',
          name: 'Claims CSV',
          versionNumber: 1,
          columns: ['claimId', 'paymentAmount'],
          allocationMode: 'sequential',
          exhaustionPolicy: 'stop_thread',
          resolvedPath: csvPath,
        },
      ],
      headerPropEntries: [{ headerName: 'Authorization', propName: 'PEDP_CUSTOM_HEADER_0' }],
      runDir: tempDir,
    });

    // Warm-up (10s) + ramp (30s) + peak (40s) + cool-down (10s) = 4 phases, 90s total
    assert.equal(compiled.compilationSummary.stageCount, 4);
    assert.equal(compiled.compilationSummary.totalConfiguredDurationSeconds, 90);
    assert.equal(compiled.compilationSummary.phases[0].delaySeconds, 0);
    assert.equal(compiled.compilationSummary.phases[1].delaySeconds, 10);
    assert.equal(compiled.compilationSummary.phases[2].delaySeconds, 40);
    assert.equal(compiled.compilationSummary.phases[3].delaySeconds, 80);

    // Verify XML escaping, CSVDataSet, JSONPostProcessor, RegexExtractor, JSONPathAssertion, property-only auth
    assert.ok(compiled.jmxXml.includes('VU Stress &lt;Alpha &amp; Beta&gt;'));
    assert.ok(compiled.jmxXml.includes('<CSVDataSet '));
    assert.ok(compiled.jmxXml.includes('<boolProp name="recycle">false</boolProp>'));
    assert.ok(compiled.jmxXml.includes('<boolProp name="stopThread">true</boolProp>'));
    assert.ok(compiled.jmxXml.includes('<JSONPostProcessor '));
    assert.ok(compiled.jmxXml.includes('<RegexExtractor '));
    assert.ok(compiled.jmxXml.includes('<JSONPathAssertion '));
    assert.ok(compiled.jmxXml.includes('${__P(PEDP_CUSTOM_HEADER_0,)}'));
    assert.ok(compiled.jmxXml.includes('${claimId}'));
    assert.ok(compiled.jmxXml.includes('${tok}'));
    assert.equal(compiled.jmxXml.includes('follow_redirects">true'), false);
  });

  it('5. Compiles RPS-driven multi-stage workload with ConstantThroughputTimer and rejects tampered/unsafe JMX', () => {
    const wl = createWorkloadDefinition({
      name: 'RPS Arrival Rate Profile',
      pattern: 'spike',
      loadModel: 'rps',
      concurrencyLimit: 40,
      stages: [
        { stageId: 'base', name: 'Baseline RPS', durationSeconds: 20, rampUpSeconds: 2, targetRps: 10, executionOrder: 1 },
        { stageId: 'burst', name: 'Spike RPS', durationSeconds: 15, rampUpSeconds: 2, targetRps: 30, executionOrder: 2 },
      ],
    });
    const journey = validateAndNormalizeJourney({
      name: 'Health Check Journey',
      steps: [{ stepKey: 'h', name: 'GET /health', stepType: 'http_request', httpMethod: 'GET', requestPath: '/health' }],
    });
    const contract = buildExecutionContract({
      runId: 'run-rps-compile-1',
      application: { id: 'sample-billing', name: 'Sample Billing API', builtIn: true },
      environment: { id: 'sample-billing-default', name: 'default', baseUrl: 'http://127.0.0.1:3001' },
      workloadDefinition: wl.definition,
      workloadVersion: 1,
      journeys: [journey],
      effectivePolicy: wl.effectivePolicy,
    });

    const compiled = compileExecutionContractToJmx({
      executionContract: contract,
      journeys: [journey],
      datasets: [],
    });

    assert.equal(compiled.compilationSummary.loadModel, 'rps');
    assert.equal(compiled.compilationSummary.stageCount, 2);
    // 10 RPS = 600 samples/min; 30 RPS = 1800 samples/min
    assert.ok(compiled.jmxXml.includes('<ConstantThroughputTimer '));
    assert.ok(compiled.jmxXml.includes('<value>600</value>'));
    assert.ok(compiled.jmxXml.includes('<value>1800</value>'));

    // Post-compilation validator rejects JSR223/Groovy or plaintext Bearer tokens
    assert.throws(
      () => validateCompiledJmxXml(`${compiled.jmxXml.replace('</hashTree>', '<JSR223Sampler/></hashTree>')}`),
      (err) => err.statusCode === 400
    );
    assert.throws(
      () => validateCompiledJmxXml(compiled.jmxXml.replace('GET /health', 'Bearer super_secret_token_value_12345')),
      (err) => err.statusCode === 400
    );
  });

  it('6. POST /api/workloads/preview returns accurate Execution Preview with configured vs. measured disclaimer', async () => {
    const res = await request(app)
      .post('/api/workloads/preview')
      .send({
        applicationId: 'sample-billing',
        workload: {
          name: 'Preview Load',
          pattern: 'load',
          loadModel: 'rps',
          targetRps: 25,
          concurrencyLimit: 30,
          durationSeconds: 60,
          rampUpSeconds: 10,
        },
        journey: {
          name: 'Claims Read',
          steps: [
            { stepKey: 's1', name: 'List Claims', stepType: 'http_request', httpMethod: 'GET', requestPath: '/api/claims' },
          ],
        },
      });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.valid, true);
    assert.equal(res.body.preview.executionEngine, 'apache-jmeter-5.6.3');
    assert.equal(res.body.preview.workload.loadModel, 'rps');
    assert.equal(res.body.preview.workload.configuredTargetRps, 25);
    assert.equal(res.body.preview.journey.stepCount, 1);
    assert.match(res.body.preview.measurementDisclaimer, /measured exclusively from real Apache JMeter JTL/i);
  });

  it('7. Compiles dataset exhaustion policies accurately: stop_test emits pure-XML SwitchController + TestAction(target=TEST), stop_thread sets stopThread=true', () => {
    const csvPath = path.join(tempDir, 'exhaust-unit.csv');
    fs.writeFileSync(csvPath, 'claimId\nC-1\nC-2\n', 'utf8');

    const wl = createWorkloadDefinition({
      name: 'Exhaustion Unit Test',
      pattern: 'load',
      loadModel: 'vu',
      virtualUsers: 4,
      durationSeconds: 30,
      rampUpSeconds: 0,
    });
    const journey = validateAndNormalizeJourney({
      name: 'Claim Probe',
      steps: [{ stepKey: 's1', name: 'GET Claim', stepType: 'http_request', httpMethod: 'GET', requestPath: '/api/claims/{{claimId}}' }],
    });
    const contract = buildExecutionContract({
      runId: 'run-exhaust-unit-1',
      application: { id: 'sample-billing', name: 'Sample Billing API', builtIn: true },
      environment: { id: 'sample-billing-default', name: 'default', baseUrl: 'http://127.0.0.1:3001' },
      workloadDefinition: wl.definition,
      workloadVersion: 1,
      journeys: [journey],
      effectivePolicy: wl.effectivePolicy,
    });

    const compiledStopTest = compileExecutionContractToJmx({
      executionContract: contract,
      journeys: [journey],
      datasets: [
        { datasetKey: 'ds1', name: 'Claims', versionNumber: 1, columns: ['claimId'], allocationMode: 'sequential', exhaustionPolicy: 'stop_test', resolvedPath: csvPath },
      ],
      runDir: tempDir,
    });
    assert.ok(compiledStopTest.jmxXml.includes('<boolProp name="recycle">false</boolProp>'));
    assert.ok(compiledStopTest.jmxXml.includes('<boolProp name="stopThread">false</boolProp>'));
    assert.ok(compiledStopTest.jmxXml.includes('<SwitchController '));
    assert.ok(compiledStopTest.jmxXml.includes('pedp_eof_${claimId}'));
    assert.ok(compiledStopTest.jmxXml.includes('testname="pedp_eof_&lt;EOF&gt;"'));
    assert.ok(compiledStopTest.jmxXml.includes('<intProp name="ActionProcessor.target">2</intProp>'));
    assert.ok(compiledStopTest.jmxXml.includes('on_sample_error">startnextloop<'));

    const compiledStopThread = compileExecutionContractToJmx({
      executionContract: contract,
      journeys: [journey],
      datasets: [
        { datasetKey: 'ds1', name: 'Claims', versionNumber: 1, columns: ['claimId'], allocationMode: 'sequential', exhaustionPolicy: 'stop_thread', resolvedPath: csvPath },
      ],
      runDir: tempDir,
    });
    assert.ok(compiledStopThread.jmxXml.includes('<boolProp name="stopThread">true</boolProp>'));
    assert.equal(compiledStopThread.jmxXml.includes('<SwitchController '), false);
  });
});
