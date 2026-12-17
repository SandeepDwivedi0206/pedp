/**
 * PEDP Executive Narrative Layer (optional LLM, always-available rule-based fallback)
 *
 * Guarantees:
 *   - The verdict comes from analyzer.js. The narrative never changes it.
 *   - Every number in the narrative must match a fact in the fact sheet. Citations use [F#].
 *   - LLM output that fails validation is discarded and replaced by the rule-based summary.
 *   - Works without any LLM configured. Nothing is sent externally unless PEDP_LLM_BASE_URL and PEDP_LLM_MODEL are set.
 *
 * LLM configuration (any OpenAI-compatible /chat/completions endpoint, e.g. Ollama, vLLM, Groq, OpenAI):
 *   PEDP_LLM_BASE_URL, PEDP_LLM_MODEL, PEDP_LLM_API_KEY (optional), PEDP_LLM_TIMEOUT_MS (optional)
 */

const UNIT_BY_METRIC = {
  avgResponseTimeMs: 'ms',
  p90ResponseTimeMs: 'ms',
  p95ResponseTimeMs: 'ms',
  p99ResponseTimeMs: 'ms',
  throughputRps: 'req/s',
  errorRatePct: '%',
};

const METRIC_LABEL = {
  avgResponseTimeMs: 'Average response time',
  p90ResponseTimeMs: 'P90 response time',
  p95ResponseTimeMs: 'P95 response time',
  p99ResponseTimeMs: 'P99 response time',
  throughputRps: 'Throughput',
  errorRatePct: 'Error rate',
};

function toFiniteOrNull(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function round2(val) {
  return Math.round(val * 100) / 100;
}

function sanitizeKey(text) {
  return String(text).replace(/[^A-Za-z0-9]+/g, '_');
}

/**
 * Builds the fact sheet. Each fact has a stable key (semantic) and an id (F1..Fn) used for citations.
 * Only facts in this list may appear as numbers in a narrative.
 */
function buildFactSheet(analysis, run) {
  const raw = [];
  const add = (key, label, value, unit) => {
    const n = toFiniteOrNull(value);
    if (n === null) return;
    raw.push({ key, label, value: round2(n), unit: unit || '' });
  };

  const m = analysis.metricsEvaluated || {};
  add('total_requests', 'Total requests', m.totalRequests ?? run?.summary?.totalRequests, 'requests');
  add('peak_users', 'Peak concurrent users', m.peakConcurrentUsers, 'users');
  add('avg', METRIC_LABEL.avgResponseTimeMs, m.avgResponseTimeMs, 'ms');
  add('p90', METRIC_LABEL.p90ResponseTimeMs, m.p90ResponseTimeMs, 'ms');
  add('p95', METRIC_LABEL.p95ResponseTimeMs, m.p95ResponseTimeMs, 'ms');
  add('p99', METRIC_LABEL.p99ResponseTimeMs, m.p99ResponseTimeMs, 'ms');
  add('throughput', METRIC_LABEL.throughputRps, m.throughputRps, 'req/s');
  add('error_rate', METRIC_LABEL.errorRatePct, m.errorRatePct, '%');
  add('error_count', 'Failed requests', m.errorCount, 'requests');

  const verdicts = analysis.requirementVerdicts || [];
  if (verdicts.length > 0) {
    add('req_total', 'Requirements evaluated', verdicts.length, 'requirements');
    add('req_passed', 'Requirements passed', verdicts.filter((v) => v.verdict === 'PASS').length, 'requirements');
    add('req_failed', 'Requirements failed', verdicts.filter((v) => v.verdict === 'FAIL').length, 'requirements');
    add('req_not_measured', 'Requirements not measured', verdicts.filter((v) => v.verdict === 'NOT_MEASURED').length, 'requirements');
    for (const v of verdicts) {
      const k = sanitizeKey(v.id);
      const unit = UNIT_BY_METRIC[v.metric] || '';
      if (v.measured !== null) add(`req_${k}_measured`, `${v.id} measured ${v.metric}`, v.measured, unit);
      add(`req_${k}_target`, `${v.id} target (${v.operator})`, v.target, unit);
    }
  }

  const findings = analysis.findings || [];
  add('findings_critical', 'Critical findings', findings.filter((f) => f.severity === 'critical').length, 'findings');
  add('findings_warning', 'Warning findings', findings.filter((f) => f.severity === 'warning').length, 'findings');

  const cmp = analysis.baselineComparison;
  if (cmp && cmp.comparable) {
    for (const r of cmp.regressions || []) {
      add(`reg_${r.metric}_baseline`, `${METRIC_LABEL[r.metric] || r.metric} (baseline)`, r.baseline, UNIT_BY_METRIC[r.metric] || '');
      add(`reg_${r.metric}_current`, `${METRIC_LABEL[r.metric] || r.metric} (current)`, r.current, UNIT_BY_METRIC[r.metric] || '');
    }
  }

  const knee = analysis.saturationKnee;
  if (knee) {
    add('knee_vus', 'Active VUs at latency knee', knee.activeThreadsAtKnee, 'users');
    add('knee_latency', 'Latency at knee', knee.observedValueMs, 'ms');
    add('knee_baseline', 'Early-stage median latency before knee', knee.baselineValueMs, 'ms');
  }

  return raw.map((f, i) => ({ id: `F${i + 1}`, ...f }));
}

function fmt(fact) {
  return fact.unit === '%' ? `${fact.value}%` : `${fact.value} ${fact.unit}`.trim();
}

/** Counts are written as bare numbers so the sentence reads naturally ("2 of 4 requirements"). */
function num(fact) {
  return String(fact.value);
}

/** Deterministic summary built only from the fact sheet. Always available, no LLM needed. */
function ruleBasedNarrative(analysis, run, facts = buildFactSheet(analysis, run)) {
  const byKey = new Map(facts.map((f) => [f.key, f]));
  const has = (key) => byKey.has(key);
  const cite = (key) => (byKey.has(key) ? ` [${byKey.get(key).id}]` : '');
  const sentences = [];

  sentences.push(`Overall verdict: ${analysis.verdict}.`);

  if (has('total_requests')) {
    const parts = [`The run recorded ${fmt(byKey.get('total_requests'))}${cite('total_requests')}`];
    if (has('p95')) parts.push(`with P95 response time of ${fmt(byKey.get('p95'))}${cite('p95')}`);
    if (has('p99')) parts.push(`P99 of ${fmt(byKey.get('p99'))}${cite('p99')}`);
    if (has('error_rate')) parts.push(`and an error rate of ${fmt(byKey.get('error_rate'))}${cite('error_rate')}`);
    sentences.push(`${parts.join(', ')}.`);
  } else {
    sentences.push('No measured summary is available for this run, so no performance figures are reported.');
  }

  if (has('req_total')) {
    sentences.push(
      `${num(byKey.get('req_passed'))}${cite('req_passed')} of ${num(byKey.get('req_total'))}${cite('req_total')} requirements passed and ${num(byKey.get('req_failed'))}${cite('req_failed')} failed.`
    );
    for (const v of analysis.requirementVerdicts.filter((x) => x.verdict === 'FAIL')) {
      const k = sanitizeKey(v.id);
      if (has(`req_${k}_measured`) && has(`req_${k}_target`)) {
        sentences.push(
          `${v.id} measured ${fmt(byKey.get(`req_${k}_measured`))}${cite(`req_${k}_measured`)} against a target of ${v.operator} ${fmt(byKey.get(`req_${k}_target`))}${cite(`req_${k}_target`)}.`
        );
      }
    }
  }

  const c = byKey.get('findings_critical');
  const w = byKey.get('findings_warning');
  if (c && w && (c.value > 0 || w.value > 0)) {
    sentences.push(`The analysis raised ${num(c)}${cite('findings_critical')} critical and ${num(w)}${cite('findings_warning')} warning findings.`);
  }

  const cmp = analysis.baselineComparison;
  if (cmp && !cmp.comparable) {
    sentences.push('The baseline comparison was skipped because the scenarios differ.');
  } else if (cmp && cmp.regressions.length === 0) {
    sentences.push(`No metric breached the ${cmp.tolerancePct}% baseline tolerance.`);
  } else if (cmp && cmp.regressions.length > 0) {
    const items = cmp.regressions.map((r) => {
      const label = METRIC_LABEL[r.metric] || r.metric;
      const b = byKey.get(`reg_${r.metric}_baseline`);
      const cur = byKey.get(`reg_${r.metric}_current`);
      if (!b || !cur) return `${label} changed by ${r.changeText}`;
      return `${label} moved from ${fmt(b)}${cite(`reg_${r.metric}_baseline`)} to ${fmt(cur)}${cite(`reg_${r.metric}_current`)}`;
    });
    sentences.push(`Compared with baseline ${cmp.baselineRunId}, these metrics regressed: ${items.join('; ')}.`);
  }

  if (has('knee_vus') && has('knee_latency')) {
    sentences.push(
      `Latency rose above twice its early-stage median at about ${fmt(byKey.get('knee_vus'))}${cite('knee_vus')} active, with observed latency of ${fmt(byKey.get('knee_latency'))}${cite('knee_latency')}. Treat this as a capacity indicator to verify, not a confirmed root cause.`
    );
  }

  sentences.push('Root-cause hypotheses are listed in the bottleneck findings and remain unverified until checked.');
  return sentences.join(' ');
}

/**
 * Validates a narrative against the fact sheet and the analysis verdict.
 * Returns { ok, issues, citedFactIds }.
 */
function validateNarrative(text, facts, verdict) {
  const issues = [];
  const body = String(text || '').trim();
  if (!body) issues.push('narrative is empty');
  if (body.length > 1500) issues.push('narrative exceeds 1500 characters');

  const factIds = new Set(facts.map((f) => f.id));
  const citedFactIds = [...body.matchAll(/\[(F\d+)\]/g)].map((m) => m[1]);
  for (const id of citedFactIds) {
    if (!factIds.has(id)) issues.push(`unknown citation [${id}]`);
  }

  const stripped = body.replace(/\[F\d+\]/g, ' ');

  const verdictClaims = [...stripped.matchAll(/verdict\W{0,3}(?:is\s+)?(PASS|WARN|FAIL|INCOMPLETE)\b/gi)].map((m) =>
    m[1].toUpperCase()
  );
  if (verdictClaims.length === 0) issues.push('narrative does not state the overall verdict');
  for (const claimed of verdictClaims) {
    if (claimed !== verdict) issues.push(`states verdict ${claimed} but the analysis verdict is ${verdict}`);
  }

  const allowed = facts.map((f) => f.value);
  const numberTokens = [...stripped.matchAll(/(?<![A-Za-z0-9_-])-?\d+(?:[.,]\d+)*/g)].map((m) => m[0]);
  for (const token of numberTokens) {
    const n = parseNumberToken(token);
    if (n === null) {
      issues.push(`unreadable number ${token}`);
      continue;
    }
    // Exact match at the fact sheet's 2-decimal precision. No relative tolerance, so near-miss numbers are rejected.
    const matched = allowed.some((a) => Math.abs(Math.abs(a) - Math.abs(n)) < 0.01);
    if (!matched) issues.push(`number ${token} is not in the fact sheet`);
  }

  return { ok: issues.length === 0, issues: [...new Set(issues)], citedFactIds: [...new Set(citedFactIds)] };
}

function parseNumberToken(token) {
  let t = token;
  if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(t)) {
    t = t.replace(/,/g, '');
  } else {
    t = t.replace(',', '.');
  }
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function buildMessages(analysis, facts) {
  const factLines = facts.map((f) => `${f.id}: ${f.label} = ${f.value}${f.unit ? ` ${f.unit}` : ''}`).join('\n');
  const categories = [...new Set((analysis.findings || []).filter((f) => f.severity !== 'pass').map((f) => `[${f.severity}] ${f.category}`))];

  const system = [
    'You write short executive summaries of load test results for stakeholders.',
    'Rules:',
    '- Use only the facts listed. Cite every number or claim with its fact id in square brackets, for example [F3].',
    '- Do not write any number that is not in the facts list.',
    `- State the overall verdict exactly as: "Overall verdict: ${analysis.verdict}."`,
    '- Describe root causes only as unverified hypotheses.',
    '- Maximum 120 words. Plain text with no markdown headings.',
  ].join('\n');

  const user = [
    `Facts:\n${factLines || '(no measured facts)'}`,
    `Finding categories:\n${categories.join('\n') || '- none'}`,
  ].join('\n\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

function loadLlmConfig(env = process.env) {
  const baseUrl = String(env.PEDP_LLM_BASE_URL || '').trim().replace(/\/+$/, '');
  const model = String(env.PEDP_LLM_MODEL || '').trim();
  return {
    enabled: Boolean(baseUrl && model),
    baseUrl,
    model,
    apiKey: env.PEDP_LLM_API_KEY || '',
    timeoutMs: Number(env.PEDP_LLM_TIMEOUT_MS) || 20000,
  };
}

async function callChatCompletion(cfg, messages, fetchImpl = fetch) {
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;

  const res = await fetchImpl(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: cfg.model, messages, temperature: 0, max_tokens: 400 }),
    signal: AbortSignal.timeout(cfg.timeoutMs),
  });
  if (!res.ok) throw new Error(`LLM endpoint returned HTTP ${res.status}`);

  const body = await res.json();
  const content = body && body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content;
  if (typeof content !== 'string' || !content.trim()) throw new Error('LLM response contained no message content');
  return content.trim();
}

/**
 * Produces the executive narrative. Never throws: any LLM problem falls back to the rule-based summary
 * and records why in fallbackReason.
 */
function buildRuleOnlyNarrative(analysis, run) {
  const facts = buildFactSheet(analysis, run);
  const text = ruleBasedNarrative(analysis, run, facts);
  return {
    mode: 'rule-based',
    text,
    model: null,
    facts,
    validation: validateNarrative(text, facts, analysis.verdict),
    fallbackReason: null,
  };
}

async function generateNarrative({ analysis, run, llmConfig = { enabled: false }, fetchImpl = fetch }) {
  const facts = buildFactSheet(analysis, run);
  const ruleOnly = buildRuleOnlyNarrative(analysis, run);

  if (!llmConfig.enabled) {
    return { ...ruleOnly, fallbackReason: 'LLM not configured; showing rule-based summary' };
  }

  try {
    const text = await callChatCompletion(llmConfig, buildMessages(analysis, facts), fetchImpl);
    const validation = validateNarrative(text, facts, analysis.verdict);
    if (!validation.ok) {
      return { ...ruleOnly, fallbackReason: `LLM narrative rejected: ${validation.issues.join('; ')}` };
    }
    return { mode: 'llm', text, model: llmConfig.model, facts, validation, fallbackReason: null };
  } catch (err) {
    return { ...ruleOnly, fallbackReason: `LLM unavailable: ${err.message}` };
  }
}

module.exports = {
  buildFactSheet,
  ruleBasedNarrative,
  buildRuleOnlyNarrative,
  validateNarrative,
  buildMessages,
  loadLlmConfig,
  callChatCompletion,
  generateNarrative,
};
