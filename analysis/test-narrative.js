/**
 * Tests for the executive narrative layer (analysis/narrative.js).
 * Run: node analysis/test-narrative.js
 */

const assert = require('assert');
const { analyzePerformance } = require('./analyzer');
const {
  buildFactSheet,
  ruleBasedNarrative,
  validateNarrative,
  buildMessages,
  loadLlmConfig,
  generateNarrative,
} = require('./narrative');

const healthyRun = {
  runId: 'load-20261217-100000-aaaaaa',
  scenario: 'load',
  status: 'completed',
  summary: {
    totalRequests: 4000,
    errorCount: 0,
    errorRatePct: 0,
    avgResponseTimeMs: 14.5,
    maxResponseTimeMs: 120,
    p90ResponseTimeMs: 24,
    p95ResponseTimeMs: 32,
    p99ResponseTimeMs: 55,
    throughputRps: 66.7,
    endpoints: {},
  },
  timeSeries: [
    { bucket: 'a', activeThreads: 25, throughputRps: 70, p95ResponseTimeMs: 28, errorRatePct: 0 },
    { bucket: 'b', activeThreads: 25, throughputRps: 69, p95ResponseTimeMs: 29, errorRatePct: 0 },
    { bucket: 'c', activeThreads: 25, throughputRps: 68, p95ResponseTimeMs: 30, errorRatePct: 0 },
    { bucket: 'd', activeThreads: 25, throughputRps: 67, p95ResponseTimeMs: 31, errorRatePct: 0 },
  ],
};

const degradedRun = {
  runId: 'load-20261217-110000-bbbbbb',
  scenario: 'load',
  status: 'completed',
  summary: {
    totalRequests: 1500,
    errorCount: 90,
    errorRatePct: 6,
    avgResponseTimeMs: 780,
    maxResponseTimeMs: 3200,
    p90ResponseTimeMs: 1180,
    p95ResponseTimeMs: 1450,
    p99ResponseTimeMs: 2850,
    throughputRps: 25,
    endpoints: {},
  },
  timeSeries: [
    { bucket: '10:05:00', activeThreads: 50, throughputRps: 50, p95ResponseTimeMs: 600, errorRatePct: 0.5 },
    { bucket: '10:05:10', activeThreads: 100, throughputRps: 48, p95ResponseTimeMs: 850, errorRatePct: 1.0 },
    { bucket: '10:05:20', activeThreads: 150, throughputRps: 27.5, p95ResponseTimeMs: 1400, errorRatePct: 7.5 },
    { bucket: '10:05:30', activeThreads: 200, throughputRps: 22.5, p95ResponseTimeMs: 1900, errorRatePct: 12.0 },
  ],
};

const requirements = [{ id: 'REQ-01', metric: 'p95ResponseTimeMs', target: 1000, operator: '<=' }];

const failingAnalysis = analyzePerformance({
  run: degradedRun,
  requirements,
  baselineRun: { runId: 'load-20261217-100000-aaaaaa', scenario: 'load', summary: healthyRun.summary },
});
const passingAnalysis = analyzePerformance({ run: healthyRun });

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

function factId(facts, key) {
  const f = facts.find((x) => x.key === key);
  assert.ok(f, `fact ${key} should exist`);
  return f.id;
}

/** Stub fetch returning an OpenAI-compatible chat completion. */
function stubFetch(content, { status = 200, captured = null } = {}) {
  return async (url, init) => {
    if (captured) captured.push({ url, init });
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => ({ choices: [{ message: { content } }] }),
    };
  };
}

const llmOn = { enabled: true, baseUrl: 'http://llm.local/v1', model: 'test-model', apiKey: '', timeoutMs: 5000 };

async function main() {
  console.log('Running PEDP Executive Narrative tests...');

  await check('fact sheet assigns stable F-ids and includes measured P95 for the degraded run', () => {
    const facts = buildFactSheet(failingAnalysis, degradedRun);
    assert.strictEqual(facts[0].id, 'F1');
    const p95 = facts.find((f) => f.key === 'p95');
    assert.strictEqual(p95.value, 1450);
    assert.strictEqual(p95.unit, 'ms');
    assert.ok(facts.some((f) => f.key === 'req_REQ_01_measured'));
    assert.ok(facts.some((f) => f.key === 'knee_vus'));
  });

  await check('rule-based narrative for failing run states verdict, cites facts, and passes validation', () => {
    const facts = buildFactSheet(failingAnalysis, degradedRun);
    const text = ruleBasedNarrative(failingAnalysis, degradedRun, facts);
    assert.ok(text.startsWith('Overall verdict: FAIL.'));
    assert.ok(text.includes(`[${factId(facts, 'p95')}]`));
    assert.ok(text.includes('REQ-01 measured'));
    const validation = validateNarrative(text, facts, failingAnalysis.verdict);
    assert.strictEqual(validation.ok, true, validation.issues.join('; '));
  });

  await check('rule-based narrative for healthy run is valid and reports no regression', () => {
    const facts = buildFactSheet(passingAnalysis, healthyRun);
    const text = ruleBasedNarrative(passingAnalysis, healthyRun, facts);
    assert.ok(text.startsWith('Overall verdict: PASS.'));
    assert.strictEqual(validateNarrative(text, facts, 'PASS').ok, true);
  });

  await check('validator rejects invented numbers, wrong verdicts, unknown citations, and missing verdicts', () => {
    const facts = buildFactSheet(failingAnalysis, degradedRun);
    const p95 = factId(facts, 'p95');

    const invented = validateNarrative(`Overall verdict: FAIL. P95 was 9999 ms [${p95}].`, facts, 'FAIL');
    assert.strictEqual(invented.ok, false);
    assert.ok(invented.issues.some((i) => i.includes('9999')));

    const wrongVerdict = validateNarrative(`Overall verdict: PASS. P95 was 1450 ms [${p95}].`, facts, 'FAIL');
    assert.ok(wrongVerdict.issues.some((i) => i.includes('states verdict PASS')));

    const unknownCite = validateNarrative('Overall verdict: FAIL. Something [F999].', facts, 'FAIL');
    assert.ok(unknownCite.issues.some((i) => i.includes('unknown citation [F999]')));

    const noVerdict = validateNarrative(`P95 was 1450 ms [${p95}].`, facts, 'FAIL');
    assert.ok(noVerdict.issues.some((i) => i.includes('does not state the overall verdict')));
  });

  await check('validator accepts thousands separators and ignores requirement IDs and fact citations', () => {
    const facts = buildFactSheet(failingAnalysis, degradedRun);
    const p95 = factId(facts, 'p95');
    const text = `Overall verdict: FAIL. REQ-01 saw 1,450 ms [${p95}].`;
    assert.strictEqual(validateNarrative(text, facts, 'FAIL').ok, true);
  });

  await check('without LLM configuration generateNarrative returns rule-based output with a reason', async () => {
    const result = await generateNarrative({ analysis: failingAnalysis, run: degradedRun, llmConfig: { enabled: false } });
    assert.strictEqual(result.mode, 'rule-based');
    assert.ok(result.fallbackReason.includes('not configured'));
    assert.strictEqual(result.validation.ok, true);
  });

  await check('valid LLM output is used and the request carries facts, temperature 0, and the API key', async () => {
    const facts = buildFactSheet(failingAnalysis, degradedRun);
    const text = `Overall verdict: FAIL. P95 reached 1450 ms [${factId(facts, 'p95')}], breaching the 1000 ms requirement [${factId(facts, 'req_REQ_01_target')}].`;
    const captured = [];
    const result = await generateNarrative({
      analysis: failingAnalysis,
      run: degradedRun,
      llmConfig: { ...llmOn, apiKey: 'secret-key' },
      fetchImpl: stubFetch(text, { captured }),
    });
    assert.strictEqual(result.mode, 'llm');
    assert.strictEqual(result.text, text);
    assert.strictEqual(captured[0].url, 'http://llm.local/v1/chat/completions');
    assert.strictEqual(captured[0].init.headers.Authorization, 'Bearer secret-key');
    const body = JSON.parse(captured[0].init.body);
    assert.strictEqual(body.temperature, 0);
    assert.ok(body.messages[1].content.includes('F1:'));
  });

  await check('LLM output with an invented number is rejected and the rule-based summary is shown', async () => {
    const result = await generateNarrative({
      analysis: failingAnalysis,
      run: degradedRun,
      llmConfig: llmOn,
      fetchImpl: stubFetch('Overall verdict: FAIL. P95 was 777 ms.'),
    });
    assert.strictEqual(result.mode, 'rule-based');
    assert.ok(result.fallbackReason.startsWith('LLM narrative rejected'));
    assert.ok(result.fallbackReason.includes('777'));
  });

  await check('LLM output that contradicts the verdict is rejected', async () => {
    const result = await generateNarrative({
      analysis: failingAnalysis,
      run: degradedRun,
      llmConfig: llmOn,
      fetchImpl: stubFetch('Overall verdict: PASS. All good.'),
    });
    assert.strictEqual(result.mode, 'rule-based');
    assert.ok(result.fallbackReason.includes('states verdict PASS'));
  });

  await check('LLM HTTP errors, network errors, and empty responses fall back without throwing', async () => {
    const http500 = await generateNarrative({
      analysis: passingAnalysis,
      run: healthyRun,
      llmConfig: llmOn,
      fetchImpl: stubFetch('', { status: 500 }),
    });
    assert.strictEqual(http500.mode, 'rule-based');
    assert.ok(http500.fallbackReason.includes('HTTP 500'));

    const network = await generateNarrative({
      analysis: passingAnalysis,
      run: healthyRun,
      llmConfig: llmOn,
      fetchImpl: async () => {
        throw new Error('connect ECONNREFUSED');
      },
    });
    assert.ok(network.fallbackReason.includes('ECONNREFUSED'));

    const empty = await generateNarrative({
      analysis: passingAnalysis,
      run: healthyRun,
      llmConfig: llmOn,
      fetchImpl: stubFetch('   '),
    });
    assert.ok(empty.fallbackReason.includes('no message content'));
  });

  await check('loadLlmConfig is enabled only with both base URL and model, and trims trailing slashes', () => {
    assert.strictEqual(loadLlmConfig({}).enabled, false);
    assert.strictEqual(loadLlmConfig({ PEDP_LLM_BASE_URL: 'http://x/v1/' }).enabled, false);
    const cfg = loadLlmConfig({ PEDP_LLM_BASE_URL: 'http://x/v1/', PEDP_LLM_MODEL: 'm' });
    assert.strictEqual(cfg.enabled, true);
    assert.strictEqual(cfg.baseUrl, 'http://x/v1');
  });

  await check('prompt forbids verdict changes and invented numbers', () => {
    const messages = buildMessages(failingAnalysis, buildFactSheet(failingAnalysis, degradedRun));
    assert.ok(messages[0].content.includes('Overall verdict: FAIL.'));
    assert.ok(messages[0].content.includes('Do not write any number'));
  });

  await check('report with narrative: HTML shows Executive Summary and JSON carries the fact sheet', async () => {
    const { generateReportsWithNarrative } = require('./reportGenerator');
    const generated = await generateReportsWithNarrative({
      run: degradedRun,
      requirements: [{ id: 'REQ-01', metric: 'p95ResponseTimeMs', operator: '<=', target: 1000 }],
      baselineRun: { runId: 'load-20261217-100000-aaaaaa', scenario: 'load', summary: healthyRun.summary },
      llmConfig: { enabled: false },
    });
    assert.ok(generated.html.includes('Executive Summary'));
    assert.ok(generated.html.includes('Rule-based summary'));
    assert.ok(generated.html.includes('Overall verdict: FAIL.'));
    const json = JSON.parse(generated.json);
    assert.strictEqual(json.sections.executiveSummary.mode, 'rule-based');
    assert.ok(json.sections.executiveSummary.factSheet.length > 5);
    assert.strictEqual(json.verdict, 'FAIL');
  });

  await check('report with a rejected LLM narrative shows the rule-based text and the reason', async () => {
    const { generateReportsWithNarrative } = require('./reportGenerator');
    const generated = await generateReportsWithNarrative({
      run: degradedRun,
      llmConfig: llmOn,
      fetchImpl: stubFetch('Overall verdict: PASS. Everything is fine at 42 ms.'),
    });
    const json = JSON.parse(generated.json);
    assert.strictEqual(json.sections.executiveSummary.mode, 'rule-based');
    assert.ok(json.sections.executiveSummary.fallbackReason.includes('LLM narrative rejected'));
    assert.ok(generated.html.includes('LLM narrative rejected'));
    assert.strictEqual(json.verdict, 'FAIL');
  });

  if (failures > 0) {
    console.error(`${failures} narrative test(s) failed`);
    process.exit(1);
  }
  console.log('All executive narrative tests passed!');
}

main();
