/**
 * Tests for the script-repair agent (analysis/repair-agent.js).
 * Run: node analysis/test-repair-agent.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  EXIT,
  diagnoseFailures,
  listSamplers,
  validateEdits,
  applyEdits,
  validateStructure,
  runRepair,
  applyRepair,
  renderRepairMarkdown,
} = require('./repair-agent');

const planXml = `<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan version="1.2">
<hashTree>
<TestPlan guiclass="TestPlanGui" testclass="TestPlan" testname="PEDP - Smoke" enabled="true"/>
<hashTree>
<ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="Smoke Thread Group" enabled="true"/>
<hashTree>
<HTTPSamplerProxy guiclass="HttpTestSampleGui" testclass="HTTPSamplerProxy" testname="GET /api/claims" enabled="true">
<stringProp name="HTTPSampler.domain">\${__P(TARGET_HOST,backend)}</stringProp>
<stringProp name="HTTPSampler.path">/api/claimz?page=1&amp;limit=20</stringProp>
<stringProp name="HTTPSampler.method">GET</stringProp>
</HTTPSamplerProxy>
<hashTree>
<ResponseAssertion guiclass="AssertionGui" testclass="ResponseAssertion" testname="Assert HTTP 200" enabled="true"/>
<hashTree/>
</hashTree>
<HTTPSamplerProxy guiclass="HttpTestSampleGui" testclass="HTTPSamplerProxy" testname="GET /health" enabled="true">
<stringProp name="HTTPSampler.path">/health</stringProp>
<stringProp name="HTTPSampler.method">GET</stringProp>
</HTTPSamplerProxy>
<hashTree/>
</hashTree>
</hashTree>
</hashTree>
</jmeterTestPlan>
`;

const jtlText = [
  'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect',
  '1,10,GET /api/claims,404,Not Found,t1,text,false,Not Found,0,0,1,1,http://backend:3001/api/claimz?page=1&limit=20,10,0,5',
  '2,12,GET /api/claims,404,Not Found,t1,text,false,Not Found,0,0,1,1,http://backend:3001/api/claimz?page=1&limit=20,12,0,5',
  '3,11,GET /api/claims,404,Not Found,t2,text,false,Not Found,0,0,1,1,http://backend:3001/api/claimz?page=1&limit=20,11,0,5',
  '4,3,GET /health,200,OK,t1,text,true,,20,0,1,1,http://backend:3001/health,3,0,1',
  '5,20,"TX_01_Health_Check",200,OK,t1,text,true,,0,0,1,1,null,20,0,1',
].join('\n');

const validEdit = { testname: 'GET /api/claims', property: 'HTTPSampler.path', value: '/api/claims?page=1&limit=20' };

let failures = 0;
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => console.log(`  PASS  ${name}`))
    .catch((err) => {
      failures += 1;
      console.error(`  FAIL  ${name}: ${err.message}`);
    });
}

/** Stub fetch that returns successive chat completions with the given contents. */
function sequenceFetch(contents) {
  let i = 0;
  return async () => {
    const content = contents[Math.min(i, contents.length - 1)];
    i += 1;
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) };
  };
}

const llmOn = { enabled: true, baseUrl: 'http://llm.local/v1', model: 'm', apiKey: '', timeoutMs: 5000 };
const proposalJson = (edits) => JSON.stringify({ edits, explanation: 'Fixed the path typo.' });

async function main() {
  console.log('Running PEDP Script-Repair Agent tests...');

  await check('diagnoseFailures groups failed samples and excludes transaction controllers', () => {
    const d = diagnoseFailures(jtlText);
    assert.strictEqual(d.totalSamples, 4);
    assert.strictEqual(d.failedSamples, 3);
    assert.strictEqual(d.groups[0].count, 3);
    assert.strictEqual(d.groups[0].responseCode, '404');
    assert.strictEqual(d.groups[0].samplePath, '/api/claimz?page=1&limit=20');
  });

  await check('listSamplers reads testname, method and decoded path from the plan', () => {
    const samplers = listSamplers(planXml);
    assert.strictEqual(samplers.length, 2);
    assert.strictEqual(samplers[0].testname, 'GET /api/claims');
    assert.strictEqual(samplers[0].path, '/api/claimz?page=1&limit=20');
    assert.strictEqual(samplers[0].method, 'GET');
  });

  await check('validateEdits accepts a minimal path fix', () => {
    const v = validateEdits([validEdit], listSamplers(planXml));
    assert.strictEqual(v.ok, true, v.issues.join('; '));
  });

  await check('validateEdits rejects host, unknown samplers, traversal, injection, and bad methods', () => {
    const samplers = listSamplers(planXml);
    const cases = [
      [{ testname: 'GET /api/claims', property: 'HTTPSampler.domain', value: 'evil.example' }, 'not editable'],
      [{ testname: 'Nope', property: 'HTTPSampler.path', value: '/x' }, 'exactly one HTTP sampler'],
      [{ testname: 'GET /health', property: 'HTTPSampler.path', value: 'http://evil.example/x' }, 'relative path'],
      [{ testname: 'GET /health', property: 'HTTPSampler.path', value: '//evil.example/x' }, 'protocol-relative'],
      [{ testname: 'GET /health', property: 'HTTPSampler.path', value: '/a/../b' }, '".."'],
      [{ testname: 'GET /health', property: 'HTTPSampler.path', value: '/x<script>' }, 'relative path'],
      [{ testname: 'GET /health', property: 'HTTPSampler.path', value: '/a&amp;b' }, 'pre-escaped'],
      [{ testname: 'GET /health', property: 'HTTPSampler.method', value: 'TRACE' }, 'one of'],
    ];
    for (const [edit, expected] of cases) {
      const v = validateEdits([edit], samplers);
      assert.strictEqual(v.ok, false, `should reject ${JSON.stringify(edit)}`);
      assert.ok(v.issues.some((i) => i.includes(expected)), `expected "${expected}" in ${v.issues.join('; ')}`);
    }
    const dup = validateEdits([validEdit, validEdit], samplers);
    assert.ok(dup.issues.some((i) => i.includes('duplicates')));
  });

  await check('applyEdits escapes XML, keeps structure, and the candidate decodes to the new path', () => {
    const candidate = applyEdits(planXml, [validEdit]);
    assert.ok(candidate.includes('/api/claims?page=1&amp;limit=20'));
    const s = validateStructure(planXml, candidate);
    assert.strictEqual(s.ok, true, s.issues.join('; '));
    assert.strictEqual(listSamplers(candidate)[0].path, '/api/claims?page=1&limit=20');
    // Other samplers and the host variable are untouched.
    assert.ok(candidate.includes('${__P(TARGET_HOST,backend)}'));
  });

  await check('validateStructure flags a changed sampler count', () => {
    const broken = planXml.replace('</HTTPSamplerProxy>', '');
    assert.strictEqual(validateStructure(planXml, broken).ok, false);
  });

  await check('runRepair: valid LLM edit is written as candidate and verified', async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pedp-repair-test-'));
    try {
      const verifyCalls = [];
      const result = await runRepair({
        jtlText,
        planXml,
        llmConfig: llmOn,
        fetchImpl: sequenceFetch([proposalJson([validEdit])]),
        verify: async (candidatePath) => {
          verifyCalls.push(candidatePath);
          return { ok: true, output: 'all green' };
        },
        maxAttempts: 3,
        outDir,
      });
      assert.strictEqual(result.status, 'verified');
      assert.strictEqual(result.attempts.length, 1);
      assert.ok(fs.existsSync(result.candidatePath), 'candidate file should be written');
      assert.ok(result.verifiedPlanXml.includes('/api/claims?page=1&amp;limit=20'));
      assert.strictEqual(verifyCalls.length, 1);
      assert.strictEqual(planXml.includes('/api/claims?page=1&amp;limit=20'), false, 'original input must not change');
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  await check('runRepair: invalid proposal is rejected, feedback is sent, and a later valid one is verified', async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pedp-repair-test-'));
    try {
      const badEdit = { testname: 'GET /api/claims', property: 'HTTPSampler.domain', value: 'evil.example' };
      const seenBodies = [];
      const fetchImpl = async (url, init) => {
        seenBodies.push(JSON.parse(init.body));
        const content = seenBodies.length === 1 ? proposalJson([badEdit]) : proposalJson([validEdit]);
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) };
      };
      const result = await runRepair({
        jtlText,
        planXml,
        llmConfig: llmOn,
        fetchImpl,
        verify: async () => ({ ok: true, output: '' }),
        maxAttempts: 3,
        outDir,
      });
      assert.strictEqual(result.status, 'verified');
      assert.strictEqual(result.attempts.length, 2);
      assert.strictEqual(result.attempts[0].validation.ok, false);
      const secondPrompt = seenBodies[1].messages[1].content;
      assert.ok(secondPrompt.includes('Previous attempt was not accepted'));
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  await check('runRepair: candidates that fail verification never reach verified status', async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pedp-repair-test-'));
    try {
      const result = await runRepair({
        jtlText,
        planXml,
        llmConfig: llmOn,
        fetchImpl: sequenceFetch([proposalJson([validEdit])]),
        verify: async () => ({ ok: false, output: 'smoke still failing' }),
        maxAttempts: 2,
        outDir,
      });
      assert.strictEqual(result.status, 'no-verified-candidate');
      assert.strictEqual(result.attempts.length, 2);
      assert.strictEqual(result.verifiedPlanXml, null);
      assert.strictEqual(result.attempts[0].verification.status, 'failed');
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  await check('runRepair: without a verifier the first valid candidate is marked unverified', async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pedp-repair-test-'));
    try {
      const result = await runRepair({ jtlText, planXml, llmConfig: llmOn, fetchImpl: sequenceFetch([proposalJson([validEdit])]), outDir });
      assert.strictEqual(result.status, 'candidate-unverified');
      assert.strictEqual(result.verifiedPlanXml, null);
      assert.ok(result.candidatePath);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  await check('runRepair reports llm-not-configured and no-failures without calling anything', async () => {
    const notConfigured = await runRepair({ jtlText, planXml, llmConfig: { enabled: false } });
    assert.strictEqual(notConfigured.status, 'llm-not-configured');
    const healthyJtl = jtlText.replace(/,false,/g, ',true,');
    const healthy = await runRepair({ jtlText: healthyJtl, planXml, llmConfig: llmOn, fetchImpl: () => assert.fail('should not call LLM') });
    assert.strictEqual(healthy.status, 'no-failures');
  });

  await check('applyRepair writes the plan and a backup only for verified candidates', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pedp-apply-test-'));
    try {
      const planPath = path.join(dir, 'smoke-test.jmx');
      fs.writeFileSync(planPath, planXml, 'utf8');
      const refused = applyRepair(planPath, null, 'candidate-unverified');
      assert.strictEqual(refused.applied, false);
      assert.strictEqual(fs.existsSync(`${planPath}.bak`), false);

      const fixed = applyEdits(planXml, [validEdit]);
      const accepted = applyRepair(planPath, fixed, 'verified');
      assert.strictEqual(accepted.applied, true);
      assert.strictEqual(fs.readFileSync(`${planPath}.bak`, 'utf8'), planXml);
      assert.strictEqual(fs.readFileSync(planPath, 'utf8'), fixed);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('markdown report lists attempts, edits, and verification status', async () => {
    const result = await runRepair({ jtlText, planXml, llmConfig: llmOn, fetchImpl: sequenceFetch([proposalJson([validEdit])]) });
    const md = renderRepairMarkdown({
      runId: 'smoke-1',
      planFile: 'smoke-test.jmx',
      status: result.status,
      diagnosis: result.diagnosis,
      attempts: result.attempts,
      applied: false,
      applyReason: 'apply not requested',
    });
    assert.ok(md.includes('| GET /api/claims | HTTPSampler.path |'));
    assert.ok(md.includes('Verification: not-run'));
  });

  await check('exit code constants are distinct', () => {
    assert.strictEqual(EXIT.VERIFIED, 0);
    assert.strictEqual(EXIT.NOT_VERIFIED, 1);
    assert.strictEqual(EXIT.ERROR, 2);
  });

  if (failures > 0) {
    console.error(`${failures} repair-agent test(s) failed`);
    process.exit(1);
  }
  console.log('All script-repair agent tests passed!');
}

main();
