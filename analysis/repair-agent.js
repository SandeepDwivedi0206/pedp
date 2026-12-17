#!/usr/bin/env node
/**
 * PEDP Script-Repair Agent
 *
 * When a JMeter run fails, this agent:
 *   1. Diagnoses failed samples from results.jtl (deterministic, no LLM).
 *   2. Asks an LLM for a minimal set of edits to existing HTTP sampler paths or methods.
 *   3. Validates every edit against a strict allowlist and checks the XML structure of the result.
 *   4. Writes each valid candidate plan and runs the verification command against it, if one is given.
 *   5. Retries with feedback, up to a limit.
 *
 * Safety rules:
 *   - Only HTTPSampler.path and HTTPSampler.method can change. Hosts, ports, thread groups, assertions,
 *     data files, and sampler names are never touched.
 *   - No samplers are added or removed. Paths must be relative and cannot contain "..", "//", "<" or ">".
 *   - The real test plan changes only when --apply is given AND a candidate was verified. The original is backed up to <plan>.bak.
 *   - Nothing is executed unless --verify-cmd is given. That command receives the candidate path in PEDP_CANDIDATE_PLAN.
 *
 * Usage:
 *   node analysis/repair-agent.js --run-id <failedRunId> [--results-dir jmeter/results] [--plans-dir jmeter/test-plans]
 *     [--max-attempts 3] [--verify-cmd "<command>"] [--out performance/repairs/<dir>] [--apply]
 *
 * Exit codes: 0 = verified (or no failures), 1 = no verified candidate, 2 = could not run.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { loadLlmConfig, callChatCompletion } = require('./narrative');

const EXIT = { VERIFIED: 0, NOT_VERIFIED: 1, ERROR: 2 };
const ALLOWED_PROPERTIES = new Set(['HTTPSampler.path', 'HTTPSampler.method']);
const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const MAX_EDITS = 10;
const MAX_ATTEMPTS_LIMIT = 5;
const STRUCTURE_TOKENS = [
  '<jmeterTestPlan',
  '</jmeterTestPlan>',
  '<ThreadGroup',
  '</ThreadGroup>',
  '<HTTPSamplerProxy',
  '</HTTPSamplerProxy>',
  '<ResponseAssertion',
  '</ResponseAssertion>',
];

class RepairError extends Error {}

function round(val) {
  return Math.round(val * 100) / 100;
}

function decodeXml(text) {
  return String(text)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function encodeXml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseCsvLine(line) {
  const fields = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

/** Deterministic failure summary from a JMeter JTL (CSV). Transaction controllers are excluded. */
function diagnoseFailures(jtlText) {
  const empty = { totalSamples: 0, failedSamples: 0, errorRatePct: 0, groups: [] };
  const lines = String(jtlText || '')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  if (lines.length < 2) return empty;

  const header = parseCsvLine(lines[0]).map((h) => h.trim());
  const col = (name) => header.indexOf(name);
  const iLabel = col('label');
  const iCode = col('responseCode');
  const iSuccess = col('success');
  const iMessage = col('failureMessage');
  const iUrl = col('URL');
  if (iLabel < 0 || iSuccess < 0) return empty;

  let total = 0;
  let failed = 0;
  const groups = new Map();
  for (const line of lines.slice(1)) {
    const cols = parseCsvLine(line);
    const label = (cols[iLabel] || '').trim();
    if (label.startsWith('TX_')) continue;
    total += 1;
    if (String(cols[iSuccess] || '').toLowerCase() === 'true') continue;

    failed += 1;
    const responseCode = (cols[iCode] || 'unknown').trim();
    const message = (cols[iMessage] || '').trim().slice(0, 200);
    const samplePath = (cols[iUrl] || '').replace(/^https?:\/\/[^/]+/, '').slice(0, 200);
    const key = `${label}|${responseCode}|${message}`;
    const group = groups.get(key) || { label, responseCode, message, samplePath, count: 0 };
    group.count += 1;
    groups.set(key, group);
  }

  return {
    totalSamples: total,
    failedSamples: failed,
    errorRatePct: total ? round((failed / total) * 100) : 0,
    groups: [...groups.values()].sort((a, b) => b.count - a.count).slice(0, 10),
  };
}

function readStringProp(body, name) {
  const m = body.match(new RegExp(`<stringProp name="${escapeRegex(name)}">([\\s\\S]*?)</stringProp>`));
  return m ? decodeXml(m[1]) : null;
}

/** Lists HTTP samplers in a JMX plan with their current path and method. */
function listSamplers(xml) {
  const samplers = [];
  const re = /<HTTPSamplerProxy\b[^>]*?testname="([^"]*)"[^>]*>([\s\S]*?)<\/HTTPSamplerProxy>/g;
  let m = re.exec(xml);
  while (m !== null) {
    samplers.push({
      testname: decodeXml(m[1]),
      path: readStringProp(m[2], 'HTTPSampler.path'),
      method: readStringProp(m[2], 'HTTPSampler.method'),
      start: m.index,
      end: m.index + m[0].length,
    });
    m = re.exec(xml);
  }
  return samplers;
}

/** Strict allowlist validation of LLM edits. Returns { ok, issues }. */
function validateEdits(edits, samplers) {
  const issues = [];
  if (!Array.isArray(edits) || edits.length === 0) {
    return { ok: false, issues: ['edits must be a non-empty array'] };
  }
  if (edits.length > MAX_EDITS) issues.push(`at most ${MAX_EDITS} edits are allowed`);

  const nameCounts = new Map();
  for (const s of samplers) nameCounts.set(s.testname, (nameCounts.get(s.testname) || 0) + 1);

  const seen = new Set();
  edits.forEach((e, i) => {
    const where = `edits[${i}]`;
    if (!e || typeof e !== 'object') {
      issues.push(`${where} must be an object`);
      return;
    }
    const count = nameCounts.get(e.testname) || 0;
    if (count !== 1) issues.push(`${where}.testname must match exactly one HTTP sampler (found ${count})`);

    if (!ALLOWED_PROPERTIES.has(e.property)) {
      issues.push(`${where}.property "${e.property}" is not editable`);
      return;
    }
    const key = `${e.testname}|${e.property}`;
    if (seen.has(key)) issues.push(`${where} duplicates an earlier edit for the same sampler and property`);
    seen.add(key);

    if (typeof e.value !== 'string' || e.value.length === 0 || e.value.length > 300) {
      issues.push(`${where}.value must be a non-empty string of at most 300 characters`);
      return;
    }

    if (e.property === 'HTTPSampler.path') {
      if (!/^\/[A-Za-z0-9_\-\/.?&=%:+,~$\{\}\[\]]*$/.test(e.value)) {
        issues.push(`${where}.value must be a relative path starting with / using URL-safe characters or \${variables}`);
      }
      if (e.value.startsWith('//')) issues.push(`${where}.value must not be protocol-relative`);
      if (e.value.includes('..')) issues.push(`${where}.value must not contain ".."`);
      if (/&(amp|lt|gt|quot|apos);/i.test(e.value)) {
        issues.push(`${where}.value must use raw characters, not pre-escaped XML entities`);
      }
    }
    if (e.property === 'HTTPSampler.method' && !ALLOWED_METHODS.has(e.value)) {
      issues.push(`${where}.value must be one of ${[...ALLOWED_METHODS].join(', ')}`);
    }
  });

  return { ok: issues.length === 0, issues: [...new Set(issues)] };
}

/** Applies validated edits to the XML text. Each edit rewrites one stringProp inside one sampler. */
function applyEdits(xml, edits) {
  let out = xml;
  for (const e of edits) {
    const target = listSamplers(out).find((s) => s.testname === e.testname);
    if (!target) throw new RepairError(`sampler not found: ${e.testname}`);
    const block = out.slice(target.start, target.end);
    const re = new RegExp(`(<stringProp name="${escapeRegex(e.property)}">)([\\s\\S]*?)(</stringProp>)`);
    if (!re.test(block)) throw new RepairError(`sampler "${e.testname}" has no ${e.property} element`);
    const newBlock = block.replace(re, (_match, open, _old, close) => `${open}${encodeXml(e.value)}${close}`);
    out = out.slice(0, target.start) + newBlock + out.slice(target.end);
  }
  return out;
}

/** Confirms the candidate kept the same structure and sampler list as the original. */
function validateStructure(original, candidate) {
  const issues = [];
  const count = (text, token) => text.split(token).length - 1;
  for (const token of STRUCTURE_TOKENS) {
    if (count(original, token) !== count(candidate, token)) issues.push(`element count changed for ${token}`);
  }
  const names = (xml) => listSamplers(xml).map((s) => s.testname).join('\n');
  if (names(original) !== names(candidate)) issues.push('sampler list changed');
  if (!/<\/jmeterTestPlan>\s*$/.test(candidate.trimEnd())) issues.push('candidate is not a complete JMeter plan');
  return { ok: issues.length === 0, issues };
}

function buildRepairMessages({ diagnosis, samplers, previous }) {
  const system = [
    'You repair Apache JMeter HTTP samplers that fail against the PEDP Billing API.',
    'Return JSON only, in this shape: {"edits":[{"testname":"...","property":"HTTPSampler.path","value":"..."}],"explanation":"..."}.',
    'property must be HTTPSampler.path or HTTPSampler.method.',
    'Rules: change only the paths or methods of samplers that appear in the failures. Use testname values exactly as listed.',
    'Never change hosts, ports, thread counts, assertions, or data files, and never add or remove samplers.',
    'Keep ${variables} unchanged. Keep edits minimal.',
  ].join('\n');

  const failureLines = diagnosis.groups.length
    ? diagnosis.groups.map(
        (g) => `- ${g.label} | HTTP ${g.responseCode} | ${g.count} failures | path ${g.samplePath} | message: ${g.message || 'none'}`
      )
    : ['- none'];
  const samplerLines = samplers.map((s) => `- ${s.testname} | ${s.method} | ${s.path}`);

  const user = [
    `Failures (${diagnosis.failedSamples} of ${diagnosis.totalSamples} samples failed):`,
    failureLines.join('\n'),
    'HTTP samplers in the plan (testname | method | path):',
    samplerLines.join('\n'),
    previous ? `Previous attempt was not accepted: ${previous}` : null,
  ]
    .filter(Boolean)
    .join('\n\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

function parseProposal(text) {
  const match = String(text || '').match(/\{[\s\S]*\}/);
  if (!match) throw new RepairError('LLM response contained no JSON object');
  const parsed = JSON.parse(match[0]);
  return {
    edits: Array.isArray(parsed.edits) ? parsed.edits : [],
    explanation: String(parsed.explanation || '').slice(0, 500),
  };
}

/**
 * Full repair loop. Pure with respect to the filesystem except when outDir is given (candidates are written there).
 * verify(candidatePath, candidateXml) must return { ok, output }. If omitted, the first valid candidate is returned unverified.
 */
async function runRepair({
  jtlText,
  planXml,
  llmConfig,
  fetchImpl = fetch,
  verify = null,
  maxAttempts = 3,
  outDir = null,
}) {
  const diagnosis = diagnoseFailures(jtlText);
  const samplers = listSamplers(planXml);
  const result = {
    diagnosis,
    samplerCount: samplers.length,
    attempts: [],
    status: null,
    candidatePath: null,
    verifiedPlanXml: null,
  };

  if (diagnosis.failedSamples === 0) return { ...result, status: 'no-failures' };
  if (!llmConfig || !llmConfig.enabled) return { ...result, status: 'llm-not-configured' };

  const limit = Math.min(Math.max(1, maxAttempts), MAX_ATTEMPTS_LIMIT);
  let previous = null;

  for (let n = 1; n <= limit; n += 1) {
    const attempt = { n, explanation: null, edits: [], validation: null, candidatePath: null, verification: null };
    result.attempts.push(attempt);

    let candidateXml;
    try {
      const raw = await callChatCompletion(llmConfig, buildRepairMessages({ diagnosis, samplers, previous }), fetchImpl);
      const proposal = parseProposal(raw);
      attempt.edits = proposal.edits;
      attempt.explanation = proposal.explanation;

      const editCheck = validateEdits(proposal.edits, samplers);
      if (!editCheck.ok) {
        attempt.validation = editCheck;
        previous = `edits rejected: ${editCheck.issues.join('; ')}`;
        continue;
      }

      candidateXml = applyEdits(planXml, proposal.edits);
      const structureCheck = validateStructure(planXml, candidateXml);
      attempt.validation = structureCheck;
      if (!structureCheck.ok) {
        previous = `structure check failed: ${structureCheck.issues.join('; ')}`;
        continue;
      }
    } catch (err) {
      attempt.validation = { ok: false, issues: [err.message] };
      previous = `proposal failed: ${err.message}`;
      continue;
    }

    if (outDir) {
      fs.mkdirSync(outDir, { recursive: true });
      attempt.candidatePath = path.join(outDir, `candidate-attempt-${n}.jmx`);
      fs.writeFileSync(attempt.candidatePath, candidateXml, 'utf8');
    }

    if (!verify) {
      attempt.verification = { status: 'not-run' };
      result.status = 'candidate-unverified';
      result.candidatePath = attempt.candidatePath;
      return result;
    }

    const check = await verify(attempt.candidatePath, candidateXml);
    attempt.verification = { status: check.ok ? 'verified' : 'failed', output: String(check.output || '').slice(-1500) };
    if (check.ok) {
      result.status = 'verified';
      result.candidatePath = attempt.candidatePath;
      result.verifiedPlanXml = candidateXml;
      return result;
    }
    previous = `candidate ran but verification failed: ${String(check.output || '').slice(-400)}`;
  }

  result.status = 'no-verified-candidate';
  return result;
}

/** Writes the real plan only when the candidate was verified and apply was requested. Backs up the original. */
function applyRepair(planPath, verifiedXml, status) {
  if (status !== 'verified' || !verifiedXml) {
    return { applied: false, reason: `not applied: status is ${status}` };
  }
  fs.copyFileSync(planPath, `${planPath}.bak`);
  fs.writeFileSync(planPath, verifiedXml, 'utf8');
  return { applied: true, reason: `backup written to ${planPath}.bak` };
}

function renderRepairMarkdown(report) {
  const lines = [
    `# Script repair: ${report.status}`,
    '',
    `- Failed run: \`${report.runId}\` (plan \`${report.planFile}\`)`,
    `- Failures: ${report.diagnosis.failedSamples} of ${report.diagnosis.totalSamples} samples (${report.diagnosis.errorRatePct}%)`,
    `- Status: **${report.status}**`,
    `- Applied to test plan: ${report.applied ? 'yes' : 'no'} (${report.applyReason})`,
    '',
    '## Attempts',
  ];
  for (const a of report.attempts) {
    lines.push('', `### Attempt ${a.n}`);
    if (a.explanation) lines.push('', a.explanation);
    if (a.edits.length) {
      lines.push('', '| Sampler | Property | New value |', '| --- | --- | --- |');
      for (const e of a.edits) {
        const cell = (v) => String(v ?? '').replace(/\|/g, '\\|');
        lines.push(`| ${cell(e.testname)} | ${cell(e.property)} | ${cell(e.value)} |`);
      }
    }
    const validationText = a.validation ? (a.validation.ok ? 'passed' : a.validation.issues.join('; ')) : 'n/a';
    lines.push('', `- Validation: ${validationText}`, `- Verification: ${a.verification ? a.verification.status : 'n/a'}`);
  }
  return `${lines.join('\n')}\n`;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) throw new RepairError(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    if (key === 'apply') {
      args[key] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new RepairError(`Missing value for --${key}`);
    args[key] = value;
    i += 1;
  }
  return args;
}

/** Shell command verifier. Receives the candidate path in PEDP_CANDIDATE_PLAN. Exit 0 means verified. */
function makeCommandVerifier(command, env = process.env) {
  return async (candidatePath) => {
    const res = spawnSync(command, {
      shell: true,
      env: { ...env, PEDP_CANDIDATE_PLAN: candidatePath || '' },
      encoding: 'utf8',
      timeout: 15 * 60 * 1000,
    });
    return { ok: res.status === 0, output: `${res.stdout || ''}${res.stderr || ''}` };
  };
}

async function main(argv, env = process.env, log = console.log) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    log(`[pedp-repair] ERROR: ${err.message}`);
    return EXIT.ERROR;
  }

  const runId = args['run-id'];
  if (!runId || !/^[a-zA-Z0-9_-]{3,128}$/.test(runId)) {
    log('[pedp-repair] ERROR: --run-id is required');
    return EXIT.ERROR;
  }

  try {
    const resultsDir = args['results-dir'] || path.join('jmeter', 'results');
    const plansDir = args['plans-dir'] || path.join('jmeter', 'test-plans');
    const meta = JSON.parse(fs.readFileSync(path.join(resultsDir, runId, 'run-metadata.json'), 'utf8'));
    const planFile = String(meta.planFile || '');
    if (!planFile || path.basename(planFile) !== planFile || !planFile.endsWith('.jmx')) {
      throw new RepairError(`run metadata has an unsafe planFile: "${planFile}"`);
    }
    const planPath = path.join(plansDir, planFile);
    const planXml = fs.readFileSync(planPath, 'utf8');
    const jtlText = fs.readFileSync(path.join(resultsDir, runId, 'results.jtl'), 'utf8');

    const outDir = args.out || path.join('performance', 'repairs', `${runId}-${Date.now()}`);
    const verify = args['verify-cmd'] ? makeCommandVerifier(args['verify-cmd'], env) : null;
    const maxAttempts = args['max-attempts'] ? Number(args['max-attempts']) : 3;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS_LIMIT) {
      throw new RepairError(`--max-attempts must be an integer between 1 and ${MAX_ATTEMPTS_LIMIT}`);
    }

    const result = await runRepair({
      jtlText,
      planXml,
      llmConfig: loadLlmConfig(env),
      verify,
      maxAttempts,
      outDir,
    });

    const applied = args.apply
      ? applyRepair(planPath, result.verifiedPlanXml, result.status)
      : { applied: false, reason: 'apply not requested (pass --apply to update the plan)' };

    const report = {
      reportVersion: '1.0.0',
      generatedAt: new Date().toISOString(),
      runId,
      planFile,
      status: result.status,
      diagnosis: result.diagnosis,
      samplerCount: result.samplerCount,
      attempts: result.attempts,
      candidatePath: result.candidatePath,
      applied: applied.applied,
      applyReason: applied.reason,
    };
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'repair-report.json'), JSON.stringify(report, null, 2));
    fs.writeFileSync(path.join(outDir, 'repair-report.md'), renderRepairMarkdown(report));

    log(`[pedp-repair] status=${result.status} run=${runId} report=${outDir}`);
    return result.status === 'verified' || result.status === 'no-failures' ? EXIT.VERIFIED : EXIT.NOT_VERIFIED;
  } catch (err) {
    log(`[pedp-repair] ERROR: ${err.message}`);
    return EXIT.ERROR;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}

module.exports = {
  EXIT,
  diagnoseFailures,
  listSamplers,
  validateEdits,
  applyEdits,
  validateStructure,
  runRepair,
  applyRepair,
  renderRepairMarkdown,
  makeCommandVerifier,
  main,
};
