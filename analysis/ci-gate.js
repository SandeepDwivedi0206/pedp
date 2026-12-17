#!/usr/bin/env node
/**
 * PEDP Performance Gate (CI)
 *
 * Fetches a finished run from the PEDP backend, evaluates it with the analysis engine
 * (requirement compliance + optional regression check against a committed baseline),
 * writes gate-summary.json and gate-summary.md, and exits with a CI-friendly code.
 *
 *   0 = gate passed
 *   1 = gate failed (verdict FAIL, or WARN when --fail-on WARN)
 *   2 = gate could not evaluate (unknown run, API error, invalid input)
 *
 * Usage:
 *   node analysis/ci-gate.js --run-id <runId> [--api http://localhost:3001]
 *     [--requirements performance/requirements.json]
 *     [--baseline performance/baselines/<scenario>.json]
 *     [--fail-on FAIL|WARN] [--tolerance 10] [--out performance-gate] [--write-baseline]
 *
 * Zero dependencies: uses Node 18+ built-ins only, so CI needs no npm install.
 */

const fs = require('fs');
const path = require('path');
const { analyzePerformance, normalizeRequirements } = require('./analyzer');
const { generateNarrative, loadLlmConfig } = require('./narrative');

const EXIT = { PASS: 0, GATE_FAILED: 1, ERROR: 2 };
const RUN_ID_REGEX = /^[a-zA-Z0-9_-]{3,128}$/;
const DEFAULT_REQUIREMENTS_PATH = path.join('performance', 'requirements.json');
const DEFAULT_BASELINE_DIR = path.join('performance', 'baselines');

class GateError extends Error {}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) throw new GateError(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    if (key === 'write-baseline' || key === 'use-intelligence' || key === 'fail-on-sla') {
      args[key] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new GateError(`Missing value for --${key}`);
    args[key] = value;
    i += 1;
  }
  return args;
}

function resolveConfig(args, env = process.env) {
  const runId = args['run-id'];
  if (!runId || !RUN_ID_REGEX.test(runId)) {
    throw new GateError('--run-id is required (letters, digits, _ and -; 3-128 characters)');
  }

  const failOn = String(args['fail-on'] || 'FAIL').toUpperCase();
  if (!['FAIL', 'WARN'].includes(failOn)) throw new GateError('--fail-on must be FAIL or WARN');

  const tolerance = args.tolerance === undefined ? 10 : Number(args.tolerance);
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 100) {
    throw new GateError('--tolerance must be a number between 0 and 100');
  }

  const parseOptionalNonNeg = (name) => {
    if (args[name] === undefined) return null;
    const n = Number(args[name]);
    if (!Number.isFinite(n) || n < 0) throw new GateError(`--${name} must be a non-negative number`);
    return n;
  };

  return {
    runId,
    apiBase: String(args.api || env.PEDP_API_URL || 'http://localhost:3001').replace(/\/+$/, ''),
    requirementsPath: args.requirements || null,
    baselinePath: args.baseline || null,
    failOn,
    tolerance,
    outDir: args.out || 'performance-gate',
    writeBaseline: Boolean(args['write-baseline']),
    useIntelligence: Boolean(args['use-intelligence']),
    failOnSla: Boolean(args['fail-on-sla']),
    maxP95Ms: parseOptionalNonNeg('max-p95'),
    maxP99Ms: parseOptionalNonNeg('max-p99'),
    maxErrorRatePct: parseOptionalNonNeg('max-error-rate'),
    maxThroughputDropPct: parseOptionalNonNeg('max-throughput-drop'),
  };
}

async function fetchRun(apiBase, runId, fetchImpl = fetch) {
  let res;
  try {
    res = await fetchImpl(`${apiBase}/api/tests/runs/${encodeURIComponent(runId)}`, {
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    throw new GateError(`Could not reach PEDP API at ${apiBase}: ${err.message}`);
  }
  if (res.status === 404) throw new GateError(`Run '${runId}' not found`);
  if (!res.ok) throw new GateError(`PEDP API returned HTTP ${res.status} for run '${runId}'`);

  const body = await res.json();
  const run = body && body.data ? body.data : body;
  if (!run || !run.summary) throw new GateError(`Run '${runId}' has no measured summary; nothing to gate`);
  return run;
}

async function fetchIntelligenceOptional(apiBase, runId, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(`${apiBase}/api/intelligence/runs/${encodeURIComponent(runId)}`, {
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const body = await res.json();
    return body && body.data ? body.data : null;
  } catch {
    return null;
  }
}

function loadRequirements(filePath, explicit) {
  const resolved = filePath || DEFAULT_REQUIREMENTS_PATH;
  if (!fs.existsSync(resolved)) {
    if (explicit) throw new GateError(`Requirements file not found: ${resolved}`);
    return { requirements: [], source: null };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    throw new GateError(`Requirements file is not valid JSON: ${resolved} (${err.message})`);
  }
  const list = Array.isArray(parsed) ? parsed : parsed && parsed.requirements;
  if (!Array.isArray(list)) {
    throw new GateError('Requirements file must be a JSON array or {"requirements": [...]}');
  }
  return { requirements: normalizeRequirements(list), source: resolved };
}

function loadBaseline(filePath, explicit, scenario) {
  const resolved = filePath || path.join(DEFAULT_BASELINE_DIR, `${scenario}.json`);
  if (!fs.existsSync(resolved)) {
    if (explicit) throw new GateError(`Baseline file not found: ${resolved}`);
    return { baselineRun: null, source: null };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    throw new GateError(`Baseline file is not valid JSON: ${resolved} (${err.message})`);
  }
  if (!parsed || !parsed.runId || !parsed.scenario || !parsed.summary) {
    throw new GateError(`Baseline file must contain runId, scenario and summary: ${resolved}`);
  }
  return { baselineRun: parsed, source: resolved };
}

/** Pure: builds the gate decision from a run and its analysis (100% deterministic; AI never overrides gate). */
function buildGateSummary({ run, analysis, config, requirementsSource, baselineSource, narrative = null, intelligence = null }) {
  const reasons = [];
  if (String(run.status || '').toUpperCase() !== 'COMPLETED') {
    reasons.push({
      id: 'run-not-completed',
      title: `Run status is '${run.status}'`,
      observedMeasurement: `JMeter did not exit cleanly, so this run is treated as a gate failure. Review jmeter.log for run ${run.runId}.`,
      evidenceRefs: [],
    });
  }
  for (const f of analysis.findings.filter((x) => x.severity === 'critical')) {
    reasons.push({ id: f.id, title: f.title, observedMeasurement: f.observedMeasurement, evidenceRefs: f.evidenceRefs || [] });
  }

  // P6 deterministic explicit threshold gates (independent of AI)
  const s = run.summary || {};
  if (config.maxP95Ms !== null && config.maxP95Ms !== undefined && Number(s.p95ResponseTimeMs) > config.maxP95Ms) {
    reasons.push({
      id: 'gate-max-p95-exceeded',
      title: `P95 latency ${s.p95ResponseTimeMs} ms exceeded CI limit ${config.maxP95Ms} ms`,
      observedMeasurement: `Measured P95=${s.p95ResponseTimeMs} ms > limit ${config.maxP95Ms} ms`,
      evidenceRefs: [],
    });
  }
  if (config.maxP99Ms !== null && config.maxP99Ms !== undefined && Number(s.p99ResponseTimeMs) > config.maxP99Ms) {
    reasons.push({
      id: 'gate-max-p99-exceeded',
      title: `P99 latency ${s.p99ResponseTimeMs} ms exceeded CI limit ${config.maxP99Ms} ms`,
      observedMeasurement: `Measured P99=${s.p99ResponseTimeMs} ms > limit ${config.maxP99Ms} ms`,
      evidenceRefs: [],
    });
  }
  if (config.maxErrorRatePct !== null && config.maxErrorRatePct !== undefined && Number(s.errorRatePct) > config.maxErrorRatePct) {
    reasons.push({
      id: 'gate-max-error-rate-exceeded',
      title: `Error rate ${s.errorRatePct}% exceeded CI limit ${config.maxErrorRatePct}%`,
      observedMeasurement: `Measured errorRatePct=${s.errorRatePct}% > limit ${config.maxErrorRatePct}%`,
      evidenceRefs: [],
    });
  }

  // P6 deterministic intelligence findings & SLA gate checks (AI status/hypotheses NEVER alter pass/fail)
  if (intelligence) {
    const detFindings = Array.isArray(intelligence.findings) ? intelligence.findings : [];
    for (const df of detFindings.filter((f) => f.severity === 'critical')) {
      if (!reasons.some((r) => r.id === df.findingUid)) {
        reasons.push({
          id: df.findingUid,
          title: df.title,
          observedMeasurement: df.description,
          evidenceRefs: df.evidenceRefs || [],
        });
      }
    }
    if (config.failOnSla && intelligence.slaStatus === 'violated') {
      reasons.push({
        id: 'gate-sla-violated',
        title: 'Configured P3 SLA profile was violated',
        observedMeasurement: `SLA status is '${intelligence.slaStatus}' (${(intelligence.slaImpact?.violatedThresholds || []).length} threshold violation(s)).`,
        evidenceRefs: (intelligence.slaImpact?.violatedThresholds || []).flatMap((v) => v.evidenceRefs || []),
      });
    }
    if (config.maxThroughputDropPct !== null && config.maxThroughputDropPct !== undefined) {
      const rpsDelta = intelligence.baselineComparison?.metricDeltas?.throughputRps?.percentageDelta;
      if (Number.isFinite(rpsDelta) && -rpsDelta > config.maxThroughputDropPct) {
        reasons.push({
          id: 'gate-throughput-drop-exceeded',
          title: `Throughput dropped by ${Math.abs(rpsDelta)}% (limit ${config.maxThroughputDropPct}%)`,
          observedMeasurement: `Baseline throughput delta is ${rpsDelta}% vs allowed drop ${config.maxThroughputDropPct}%.`,
          evidenceRefs: [],
        });
      }
    }
  }

  const warnings = analysis.findings
    .filter((x) => x.severity === 'warning')
    .map((x) => ({ id: x.id, title: x.title, observedMeasurement: x.observedMeasurement }));

  const effectiveVerdict =
    reasons.length > 0 || analysis.verdict === 'FAIL'
      ? 'FAIL'
      : analysis.verdict;
  const hasGateFailure = reasons.length > 0 || effectiveVerdict === 'FAIL';
  const warnTriggersFailure = config.failOn === 'WARN' && effectiveVerdict === 'WARN';
  const passed = !(hasGateFailure || warnTriggersFailure);

  return {
    gateVersion: '2.0.0',
    generatedAt: new Date().toISOString(),
    runId: run.runId,
    scenario: run.scenario,
    verdict: effectiveVerdict,
    failOn: config.failOn,
    passed,
    exitCode: passed ? EXIT.PASS : EXIT.GATE_FAILED,
    deterministicGate: true,
    aiAuthorityOverGate: false,
    requirementsSource,
    baselineSource,
    requirementVerdicts: analysis.requirementVerdicts,
    baselineComparison: analysis.baselineComparison,
    metrics: analysis.metricsEvaluated,
    intelligenceSummary: intelligence
      ? {
          analysisUid: intelligence.analysisUid,
          overallScore: intelligence.overallScore,
          scoreGrade: intelligence.scoreGrade,
          slaStatus: intelligence.slaStatus,
          regressionCount: intelligence.regressionCount,
          anomalyCount: intelligence.anomalyCount,
          aiStatus: intelligence.aiStatus,
          supplementaryRecommendations: (intelligence.recommendations || []).slice(0, 5).map((r) => ({
            recommendationUid: r.recommendationUid,
            priority: r.priority,
            title: r.title,
            supportingEvidence: r.supportingEvidence || [],
          })),
        }
      : null,
    failingReasons: reasons,
    warnings,
    executiveSummary: narrative
      ? { mode: narrative.mode, text: narrative.text, model: narrative.model, fallbackReason: narrative.fallbackReason }
      : null,
  };
}

function escapeCell(val) {
  return String(val ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

/** Pure: Markdown summary suitable for the GitHub Actions job summary. */
function renderGateMarkdown(summary) {
  const badge = summary.passed ? 'PASS' : 'FAIL';
  const lines = [
    `## Performance Gate: ${badge}`,
    '',
    `- Run: \`${summary.runId}\` (scenario \`${summary.scenario}\`)`,
    `- Verdict: **${summary.verdict}** (gate fails on ${summary.failOn === 'WARN' ? 'WARN or FAIL' : 'FAIL'})`,
    `- Requirements: ${summary.requirementsSource ? `\`${summary.requirementsSource}\`` : 'none supplied (SLA checks skipped)'}`,
    `- Baseline: ${summary.baselineSource ? `\`${summary.baselineSource}\`` : 'none found (regression check skipped)'}`,
  ];

  if (summary.metrics) {
    const m = summary.metrics;
    lines.push(
      `- Measured: P95 ${m.p95ResponseTimeMs} ms, P99 ${m.p99ResponseTimeMs} ms, throughput ${m.throughputRps} req/s, error rate ${m.errorRatePct}%`
    );
  }

  if (summary.executiveSummary) {
    const exec = summary.executiveSummary;
    lines.push('', '### Summary', '', escapeCell(exec.text));
    lines.push('', exec.mode === 'llm' ? `_LLM-written and validated against measured facts (${escapeCell(exec.model)})._` : `_Rule-based summary${exec.fallbackReason ? `: ${escapeCell(exec.fallbackReason)}` : ''}._`);
  }

  if (summary.failingReasons.length > 0) {
    lines.push('', '### Why the gate failed', '');
    for (const r of summary.failingReasons) {
      lines.push(`- **${escapeCell(r.title)}**: ${escapeCell(r.observedMeasurement)}`);
    }
  }

  if (summary.requirementVerdicts.length > 0) {
    lines.push(
      '',
      '### Requirements',
      '',
      '| ID | Metric | Scope | Target | Measured | Gap | Verdict |',
      '| --- | --- | --- | --- | --- | --- | --- |'
    );
    for (const v of summary.requirementVerdicts) {
      lines.push(
        `| ${escapeCell(v.id)} | ${escapeCell(v.metric)} | ${escapeCell(v.scope)} | ${escapeCell(`${v.operator} ${v.target}`)} | ${escapeCell(v.measured ?? 'N/A')} | ${escapeCell(v.gapPct === null ? '' : `${v.gapPct}%`)} | ${escapeCell(v.verdict)} |`
      );
    }
  }

  if (summary.baselineComparison && summary.baselineComparison.comparable) {
    const regs = summary.baselineComparison.regressions;
    lines.push('', '### Regression vs baseline', '');
    if (regs.length === 0) {
      lines.push(`No metric breached the ${summary.baselineComparison.tolerancePct}% tolerance.`);
    } else {
      for (const r of regs) {
        lines.push(`- ${escapeCell(r.metric)}: ${escapeCell(r.baseline)} -> ${escapeCell(r.current)} (${escapeCell(r.changeText)})`);
      }
    }
  }

  if (summary.warnings.length > 0) {
    lines.push('', '### Warnings (not failing the gate)', '');
    for (const w of summary.warnings) {
      lines.push(`- ${escapeCell(w.title)}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

async function runGate(argv, { env = process.env, fetchImpl = fetch, log = console.log } = {}) {
  let config;
  let args;
  try {
    args = parseArgs(argv);
    config = resolveConfig(args, env);
  } catch (err) {
    log(`[pedp-gate] ERROR: ${err.message}`);
    return EXIT.ERROR;
  }

  try {
    const run = await fetchRun(config.apiBase, config.runId, fetchImpl);
    const { requirements, source: requirementsSource } = loadRequirements(
      config.requirementsPath,
      Boolean(config.requirementsPath)
    );
    // When promoting a first baseline, the explicit target file is expected not to exist yet.
    const { baselineRun, source: baselineSource } = loadBaseline(
      config.baselinePath,
      Boolean(config.baselinePath) && !config.writeBaseline,
      run.scenario
    );

    const intelligence = config.useIntelligence
      ? await fetchIntelligenceOptional(config.apiBase, config.runId, fetchImpl)
      : null;

    const analysis = analyzePerformance({
      run,
      requirements,
      baselineRun,
      baselineTolerancePct: config.tolerance,
      infraSnapshot: null,
    });
    const narrative = await generateNarrative({
      analysis,
      run,
      llmConfig: loadLlmConfig(env),
      fetchImpl,
    });
    const summary = buildGateSummary({ run, analysis, config, requirementsSource, baselineSource, narrative, intelligence });

    fs.mkdirSync(config.outDir, { recursive: true });
    fs.writeFileSync(path.join(config.outDir, 'gate-summary.json'), JSON.stringify(summary, null, 2));
    const markdown = renderGateMarkdown(summary);
    fs.writeFileSync(path.join(config.outDir, 'gate-summary.md'), markdown);
    if (env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(env.GITHUB_STEP_SUMMARY, markdown);
    }

    if (config.writeBaseline) {
      if (summary.verdict === 'PASS' && summary.passed) {
        const target = config.baselinePath || path.join(DEFAULT_BASELINE_DIR, `${run.scenario}.json`);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(
          target,
          JSON.stringify({ runId: run.runId, scenario: run.scenario, promotedAt: new Date().toISOString(), summary: run.summary }, null, 2)
        );
        log(`[pedp-gate] Baseline promoted: ${target}`);
      } else {
        log(`[pedp-gate] Baseline NOT promoted: verdict is ${summary.verdict}; only PASS runs can become baselines.`);
      }
    }

    log(`[pedp-gate] ${summary.passed ? 'PASS' : 'FAIL'} run=${run.runId} verdict=${summary.verdict} -> ${config.outDir}`);
    for (const r of summary.failingReasons) log(`[pedp-gate]   - ${r.title}`);
    return summary.exitCode;
  } catch (err) {
    log(`[pedp-gate] ERROR: ${err.message}`);
    return EXIT.ERROR;
  }
}

if (require.main === module) {
  runGate(process.argv.slice(2)).then((code) => {
    // Set the exit code instead of calling process.exit(): on Windows, exiting while
    // fetch sockets are still closing triggers a libuv assertion (STATUS 0xC0000409).
    process.exitCode = code;
  });
}

module.exports = {
  EXIT,
  parseArgs,
  resolveConfig,
  loadRequirements,
  loadBaseline,
  buildGateSummary,
  renderGateMarkdown,
  runGate,
};
