const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const config = require('../config/env');
const { AppError } = require('../utils/errors');
const {
  resolveAndAuthorizeTarget,
  redactSensitiveText,
} = require('../security/targetPolicy');
const appConfigService = require('../services/appConfigService');
const { startAuthorizingEgressProxy } = require('./egressProxy');
const { compileExecutionContractToJmx } = require('../workload/compiler/jmeterWorkloadCompiler');

const ALLOWED_SCENARIO_PLANS = Object.freeze({
  smoke: { planFile: 'smoke-test.jmx', testType: 'smoke' },
  load: { planFile: 'load-test.jmx', testType: 'load' },
  stress: { planFile: 'stress-test.jmx', testType: 'stress' },
  spike: { planFile: 'spike-test.jmx', testType: 'spike' },
  endurance: { planFile: 'endurance-test.jmx', testType: 'endurance' },
  'billing-workflow': { planFile: 'billing-workflow-test.jmx', testType: 'load' },
});

const MAX_STDERR_TAIL_BYTES = 4096;

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeJavaPropertyValue(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

function serializeJavaProperties(propsObj) {
  const lines = [];
  for (const [key, val] of Object.entries(propsObj)) {
    if (val === undefined || val === null || val === '') continue;
    if (!/^[A-Za-z0-9_.-]+$/.test(key)) continue;
    lines.push(`${key}=${escapeJavaPropertyValue(val)}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Builds scenario-specific JMeter properties preserving all 6 scenarios,
 * stepped stress stages + Safety Threshold Guard, and spike burst profiles.
 */
function buildScenarioProperties({ runId, scenario, params, parsedTarget, dataDir, datadog }) {
  const port = parsedTarget.port
    ? Number(parsedTarget.port)
    : parsedTarget.protocol === 'https:'
      ? 443
      : 80;
  const protocol = parsedTarget.protocol.replace(/:$/, '');
  const weights = params.weights || {};

  const props = {
    TARGET_PROTOCOL: protocol,
    TARGET_HOST: parsedTarget.hostname,
    TARGET_PORT: String(port),
    DATA_DIR: dataDir,
    TEST_TYPE: scenario.testType,
    SCENARIO_NAME: scenario.id,
    TEST_RUN_ID: runId,
    USERS: String(params.users),
    RAMP_UP: String(params.rampUp),
    DURATION: String(params.duration),
    THINK_TIME_MS: String(params.thinkTimeMs),
    WEIGHT_CLAIM_READ: String(weights.claimRead ?? scenario.weights.claimRead),
    WEIGHT_CLAIM_WRITE: String(weights.claimWrite ?? scenario.weights.claimWrite),
    WEIGHT_PAYMENT_READ: String(weights.paymentRead ?? scenario.weights.paymentRead),
    WEIGHT_PAYMENT_WRITE: String(weights.paymentWrite ?? scenario.weights.paymentWrite),
    WEIGHT_FINANCIAL_REPORT: String(weights.financialReport ?? scenario.weights.financialReport),
    DD_ENV: datadog.env,
    DD_APP: params.targetApp?.id || datadog.app,
    DD_SEND_LOGS: 'false',
  };

  if (scenario.id === 'smoke') {
    props.WEIGHT_SMOKE_ALL = '100';
  }

  if (scenario.id === 'stress') {
    // Distribute configured total VUs cleanly across the 4 stepped thread groups
    const totalUsers = Math.max(4, params.users);
    const perStage = Math.max(1, Math.floor(totalUsers / 4));
    const remainder = totalUsers - perStage * 4;
    const stepWindow = Math.max(2, Math.floor(params.duration / 4));
    const stageRamp = Math.max(1, Math.min(params.rampUp, stepWindow));

    props.STAGE1_USERS = String(perStage + remainder);
    props.STAGE2_USERS = String(perStage);
    props.STAGE3_USERS = String(perStage);
    props.STAGE4_USERS = String(perStage);
    props.STAGE_RAMP_UP = String(stageRamp);
    props.STAGE1_DURATION = String(params.duration);
    props.STAGE2_DELAY = String(stepWindow);
    props.STAGE2_DURATION = String(Math.max(1, params.duration - stepWindow));
    props.STAGE3_DELAY = String(stepWindow * 2);
    props.STAGE3_DURATION = String(Math.max(1, params.duration - stepWindow * 2));
    props.STAGE4_DELAY = String(stepWindow * 3);
    props.STAGE4_DURATION = String(Math.max(1, params.duration - stepWindow * 3));

    // Preserve Safety Threshold Guard controls
    const guard = params.safetyGuard || {};
    if (guard.maxErrorRatePct !== undefined) {
      props.MAX_ERROR_RATE_PCT = String(guard.maxErrorRatePct);
    }
    if (guard.maxAvgLatencyMs !== undefined) {
      props.MAX_AVG_LATENCY_MS = String(guard.maxAvgLatencyMs);
    }
    if (guard.minSamples !== undefined) {
      props.SAFETY_MIN_SAMPLES = String(guard.minSamples);
    }
  }

  if (scenario.id === 'spike') {
    const baseUsers = Math.max(1, Math.min(params.users, Math.ceil(params.users * 0.2)));
    const spikeUsers = Math.max(1, params.users - baseUsers || params.users);
    const spikeDelay = Math.max(1, Math.floor(params.duration * 0.25));
    const spikeDuration = Math.max(2, Math.floor(params.duration * 0.35));

    props.BASE_USERS = String(baseUsers);
    props.BASE_RAMP_UP = String(Math.max(1, Math.min(params.rampUp, spikeDelay)));
    props.SPIKE_USERS = String(spikeUsers);
    props.SPIKE_RAMP_UP = String(Math.max(1, Math.min(5, params.rampUp)));
    props.SPIKE_DELAY = String(spikeDelay);
    props.SPIKE_DURATION = String(spikeDuration);
  }

  if (scenario.id === 'endurance') {
    props.POLLER_USERS = '1';
    props.POLLER_INTERVAL_MS = String(Math.min(10000, Math.max(1000, Math.floor((params.duration * 1000) / 5))));
  }

  return props;
}

/**
 * Generates an isolated, XML-escaped JMeter 5.6.3 test plan for an explicitly
 * authorized custom application registered in /api/apps.
 *
 * Security guarantees:
 * - Follow redirects is strictly disabled (follow_redirects=false, auto_redirects=false)
 *   to preserve P1 redirect-SSRF defense inside JMeter.
 * - Sensitive headers are NEVER written into the JMX XML; they are referenced via
 *   ${__P(PEDP_CUSTOM_HEADER_N,)} loaded from an ephemeral 0600 secrets properties file.
 */
function buildCustomTargetJmx({ targetApp, scenario, headerPropEntries }) {
  const endpoints = Array.isArray(targetApp.endpoints) && targetApp.endpoints.length > 0
    ? targetApp.endpoints
    : [{ label: 'GET /health', method: 'GET', path: targetApp.healthPath || '/health', weight: 100 }];

  const totalWeight = endpoints.reduce((sum, ep) => sum + (Number(ep.weight) > 0 ? Number(ep.weight) : 0), 0) || 100;

  const customHeadersXml = headerPropEntries
    .map(
      ({ headerName, propName }) => `          <elementProp name="" elementType="Header">
            <stringProp name="Header.name">${escapeXml(headerName)}</stringProp>
            <stringProp name="Header.value">\${__P(${escapeXml(propName)},)}</stringProp>
          </elementProp>`
    )
    .join('\n');

  const samplersXml = endpoints
    .map((ep, idx) => {
      const weight = Number(ep.weight) > 0 ? Number(ep.weight) : Math.round(100 / endpoints.length);
      const pct = Number(((weight / totalWeight) * 100).toFixed(2));
      const method = escapeXml(ep.method || 'GET');
      const epPath = escapeXml(ep.path || '/');
      const label = escapeXml(ep.label || `${ep.method || 'GET'} ${ep.path || '/'}`);
      const hasBody = ep.body !== undefined && ['POST', 'PUT', 'PATCH'].includes(ep.method);
      const bodyXml = hasBody
        ? `            <boolProp name="HTTPSampler.postBodyRaw">true</boolProp>
            <elementProp name="HTTPsampler.Arguments" elementType="Arguments">
              <collectionProp name="Arguments.arguments">
                <elementProp name="" elementType="HTTPArgument">
                  <boolProp name="HTTPArgument.always_encode">false</boolProp>
                  <stringProp name="Argument.value">${escapeXml(typeof ep.body === 'string' ? ep.body : JSON.stringify(ep.body))}</stringProp>
                  <stringProp name="Argument.metadata">=</stringProp>
                </elementProp>
              </collectionProp>
            </elementProp>`
        : `            <elementProp name="HTTPsampler.Arguments" elementType="Arguments" guiclass="HTTPArgumentsPanel" testclass="Arguments" testname="User Defined Variables" enabled="true">
              <collectionProp name="Arguments.arguments"/>
            </elementProp>`;

      return `        <ThroughputController guiclass="ThroughputControllerGui" testclass="ThroughputController" testname="Weight - Endpoint ${idx + 1}" enabled="true">
          <intProp name="ThroughputController.style">1</intProp>
          <boolProp name="ThroughputController.perThread">false</boolProp>
          <intProp name="ThroughputController.maxThroughput">1</intProp>
          <stringProp name="ThroughputController.percentThroughput">${pct}</stringProp>
        </ThroughputController>
        <hashTree>
          <HTTPSamplerProxy guiclass="HttpTestSampleGui" testclass="HTTPSamplerProxy" testname="${label}" enabled="true">
${bodyXml}
            <stringProp name="HTTPSampler.path">${epPath}</stringProp>
            <stringProp name="HTTPSampler.method">${method}</stringProp>
            <boolProp name="HTTPSampler.follow_redirects">false</boolProp>
            <boolProp name="HTTPSampler.auto_redirects">false</boolProp>
            <boolProp name="HTTPSampler.use_keepalive">true</boolProp>
            <boolProp name="HTTPSampler.DO_MULTIPART_POST">false</boolProp>
          </HTTPSamplerProxy>
          <hashTree/>
        </hashTree>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3">
  <hashTree>
    <TestPlan guiclass="TestPlanGui" testclass="TestPlan" testname="PEDP Custom Target - ${escapeXml(targetApp.name)} (${escapeXml(scenario.id)})" enabled="true">
      <boolProp name="TestPlan.functional_mode">false</boolProp>
      <boolProp name="TestPlan.tearDown_on_shutdown">true</boolProp>
      <boolProp name="TestPlan.serialize_threadgroups">false</boolProp>
      <elementProp name="TestPlan.user_defined_variables" elementType="Arguments" guiclass="ArgumentsPanel" testclass="Arguments" testname="User Defined Variables" enabled="true">
        <collectionProp name="Arguments.arguments"/>
      </elementProp>
    </TestPlan>
    <hashTree>
      <ConfigTestElement guiclass="HttpDefaultsGui" testclass="ConfigTestElement" testname="HTTP Request Defaults" enabled="true">
        <stringProp name="HTTPSampler.domain">\${__P(TARGET_HOST,backend)}</stringProp>
        <stringProp name="HTTPSampler.port">\${__P(TARGET_PORT,3001)}</stringProp>
        <stringProp name="HTTPSampler.protocol">\${__P(TARGET_PROTOCOL,http)}</stringProp>
        <stringProp name="HTTPSampler.contentEncoding">UTF-8</stringProp>
        <stringProp name="HTTPSampler.connect_timeout">\${__P(HTTP_CONNECT_TIMEOUT_MS,5000)}</stringProp>
        <stringProp name="HTTPSampler.response_timeout">\${__P(HTTP_RESPONSE_TIMEOUT_MS,15000)}</stringProp>
        <elementProp name="HTTPsampler.Arguments" elementType="Arguments" guiclass="HTTPArgumentsPanel" testclass="Arguments" testname="User Defined Variables" enabled="true">
          <collectionProp name="Arguments.arguments"/>
        </elementProp>
        <stringProp name="HTTPSampler.implementation">HttpClient4</stringProp>
      </ConfigTestElement>
      <hashTree/>
      <HeaderManager guiclass="HeaderPanel" testclass="HeaderManager" testname="HTTP Header Manager" enabled="true">
        <collectionProp name="HeaderManager.headers">
          <elementProp name="" elementType="Header">
            <stringProp name="Header.name">Content-Type</stringProp>
            <stringProp name="Header.value">application/json</stringProp>
          </elementProp>
          <elementProp name="" elementType="Header">
            <stringProp name="Header.name">Accept</stringProp>
            <stringProp name="Header.value">application/json</stringProp>
          </elementProp>
          <elementProp name="" elementType="Header">
            <stringProp name="Header.name">X-PEDP-Scenario</stringProp>
            <stringProp name="Header.value">\${__P(SCENARIO_NAME,${escapeXml(scenario.id)})}</stringProp>
          </elementProp>
          <elementProp name="" elementType="Header">
            <stringProp name="Header.name">X-PEDP-Test-Type</stringProp>
            <stringProp name="Header.value">\${__P(TEST_TYPE,${escapeXml(scenario.testType)})}</stringProp>
          </elementProp>
          <elementProp name="" elementType="Header">
            <stringProp name="Header.name">X-PEDP-Run-Id</stringProp>
            <stringProp name="Header.value">\${__P(TEST_RUN_ID,local)}</stringProp>
          </elementProp>
${customHeadersXml}
        </collectionProp>
      </HeaderManager>
      <hashTree/>
      <ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="Authorized Custom Target Thread Group" enabled="true">
        <stringProp name="ThreadGroup.on_sample_error">continue</stringProp>
        <elementProp name="ThreadGroup.main_controller" elementType="LoopController" guiclass="LoopControlPanel" testclass="LoopController" testname="Loop Controller" enabled="true">
          <intProp name="LoopController.loops">-1</intProp>
          <boolProp name="LoopController.continue_forever">false</boolProp>
        </elementProp>
        <stringProp name="ThreadGroup.num_threads">\${__P(USERS,5)}</stringProp>
        <stringProp name="ThreadGroup.ramp_time">\${__P(RAMP_UP,5)}</stringProp>
        <boolProp name="ThreadGroup.delayedStart">false</boolProp>
        <boolProp name="ThreadGroup.scheduler">true</boolProp>
        <stringProp name="ThreadGroup.duration">\${__P(DURATION,30)}</stringProp>
        <stringProp name="ThreadGroup.delay">0</stringProp>
        <boolProp name="ThreadGroup.same_user_on_next_iteration">true</boolProp>
      </ThreadGroup>
      <hashTree>
        <ConstantTimer guiclass="ConstantTimerGui" testclass="ConstantTimer" testname="Think Time (Constant Timer)" enabled="true">
          <stringProp name="ConstantTimer.delay">\${__P(THINK_TIME_MS,300)}</stringProp>
        </ConstantTimer>
        <hashTree/>
${samplersXml}
      </hashTree>
    </hashTree>
  </hashTree>
</jmeterTestPlan>
`;
}

function resolveDirectJavaJMeterOnWindows(jmeterBin) {
  if (process.platform !== 'win32') return null;
  if (!/\.(bat|cmd)$/i.test(jmeterBin) && jmeterBin.toLowerCase() !== 'jmeter') return null;

  const candidateBins = [];
  if (process.env.JMETER_HOME) {
    candidateBins.push(path.join(process.env.JMETER_HOME, 'bin', 'ApacheJMeter.jar'));
  }
  if (path.isAbsolute(jmeterBin)) {
    candidateBins.push(path.join(path.dirname(jmeterBin), 'ApacheJMeter.jar'));
  }
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const jar = path.join(dir, 'ApacheJMeter.jar');
    if (fs.existsSync(jar)) {
      candidateBins.push(jar);
    }
  }

  const jarPath = candidateBins.find((p) => fs.existsSync(p));
  if (!jarPath) return null;

  const javaBin = process.env.JAVA_HOME
    ? path.join(process.env.JAVA_HOME, 'bin', 'java.exe')
    : 'java';
  return {
    command: fs.existsSync(javaBin) ? javaBin : 'java',
    prefixArgs: ['-Xms256m', '-Xmx1024m', '-XX:+UseG1GC', '-Djava.awt.headless=true', '-jar', jarPath],
  };
}

function defaultKill(pid, signal) {
  process.kill(pid, signal);
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

/**
 * Scans a results directory for lingering `.pedp-pid-*.json` markers left behind
 * by an abrupt backend crash and distinguishes live orphaned JMeter processes from
 * dead stale markers. (Full durable restart recovery is reserved for P3.)
 */
function detectOrphanedProcesses(resultsDir, isPidAlive = defaultIsPidAlive) {
  const orphans = [];
  const staleMarkers = [];
  if (!resultsDir || !fs.existsSync(resultsDir)) {
    return { orphans, staleMarkers };
  }

  const entries = fs.readdirSync(resultsDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const runDir = path.join(resultsDir, entry.name);
    let files = [];
    try {
      files = fs.readdirSync(runDir);
    } catch (_) {
      continue;
    }
    for (const file of files) {
      if (!file.startsWith('.pedp-pid-') || !file.endsWith('.json')) continue;
      const markerPath = path.join(runDir, file);
      try {
        const info = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
        const alive = isPidAlive(info.pid);
        const item = {
          runId: info.runId || entry.name,
          pid: info.pid ?? null,
          startedAt: info.startedAt || null,
          markerPath,
          alive,
        };
        if (alive) orphans.push(item);
        else staleMarkers.push(item);
      } catch (_) {
        staleMarkers.push({ runId: entry.name, pid: null, markerPath, alive: false });
      }
    }
  }

  return { orphans, staleMarkers };
}

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch (_) {
    // Best-effort cleanup; ignore already-removed files
  }
}

/**
 * Prepares and launches a single isolated Apache JMeter process for a performance run.
 * Never invokes a shell; uses strict argument arrays and ephemeral 0600 property files.
 */
async function launchJMeterRun(
  { runId, scenario, params, runDir },
  adapterOptions = {}
) {
  const allowedScenario = ALLOWED_SCENARIO_PLANS[scenario.id];
  if (!allowedScenario) {
    throw new AppError(`Scenario '${scenario.id}' is not in the JMeter allowlist`, 400, 'InvalidScenario');
  }

  const targetApp = params.targetApp;
  // Re-validate and DNS-check target immediately prior to launching JMeter (P1 preservation)
  const authorization = await resolveAndAuthorizeTarget(targetApp.baseUrl, {
    isBuiltIn: Boolean(targetApp.builtIn),
    dnsLookup: adapterOptions.dnsLookup,
  });

  const testPlansDir =
    adapterOptions.testPlansDir ||
    process.env.JMETER_TEST_PLANS_DIR ||
    config.jmeter.testPlansDir;
  const dataDir =
    adapterOptions.dataDir ||
    process.env.JMETER_DATA_DIR ||
    config.jmeter.dataDir;
  const scriptsDir =
    adapterOptions.scriptsDir ||
    process.env.JMETER_SCRIPTS_DIR ||
    config.jmeter.scriptsDir;
  const executionMode = String(
    adapterOptions.executionMode ||
      process.env.JMETER_EXECUTION_MODE ||
      config.jmeter.executionMode ||
      'jmeter'
  )
    .trim()
    .toLowerCase();
  const jmeterBin =
    adapterOptions.jmeterBin ||
    process.env.JMETER_BIN ||
    config.jmeter.bin ||
    (process.platform === 'win32' ? 'jmeter.bat' : 'jmeter');
  const forceKillAfterMs = Number.isFinite(Number(adapterOptions.forceKillAfterMs))
    ? Number(adapterOptions.forceKillAfterMs)
    : config.jmeter.forceKillAfterMs;
  const spawnImpl = adapterOptions.spawnImpl || spawn;
  const killImpl = adapterOptions.killImpl || defaultKill;

  fs.mkdirSync(runDir, { recursive: true });
  const jtlPath = path.join(runDir, 'results.jtl');
  const htmlReportDir = path.join(runDir, 'html-report');
  const logPath = path.join(runDir, 'jmeter.log');

  const tempFiles = [];
  let egressProxy = null;

  const cleanupTempFiles = () => {
    while (tempFiles.length > 0) {
      safeUnlink(tempFiles.pop());
    }
  };

  try {
    // Start ephemeral per-run Authorizing Egress Proxy (127.0.0.1:0) so EVERY JMeter
    // HTTP/HTTPS connection is DNS-pinned and enforced against P1 policy at connection time.
    const enableEgressProxy = adapterOptions.enableEgressProxy !== false;
    if (enableEgressProxy) {
      egressProxy = await startAuthorizingEgressProxy({
        allowedTargetUrl: targetApp.baseUrl,
        isBuiltIn: Boolean(targetApp.builtIn),
        dnsLookup: adapterOptions.dnsLookup,
        blockRedirects: true,
      });
    }

    const props = buildScenarioProperties({
      runId,
      scenario,
      params,
      parsedTarget: authorization.parsedUrl,
      dataDir,
      datadog: config.datadog,
    });

    if (egressProxy) {
      // Force JMeter HttpClient4 to route ALL targets (including loopback/private) through our egress proxy.
      // Use RFC 2606 sentinel 'nonproxy.invalid' because JMeter's Avalon CLArgsParser rejects empty -N "".
      props['http.proxyHost'] = egressProxy.host;
      props['http.proxyPort'] = String(egressProxy.port);
      props['https.proxyHost'] = egressProxy.host;
      props['https.proxyPort'] = String(egressProxy.port);
      props['http.nonProxyHosts'] = 'nonproxy.invalid';
    }

    const secretProps = {};
    let effectiveJmxPath = path.join(testPlansDir, allowedScenario.planFile);

    if (params.compiledPlan && params.compiledPlan.executionContract) {
      // P4.2 Compiled Workload Execution:
      // ExecutionContract -> JMeter Compiler -> Existing JMeter Adapter -> Authorizing Egress Proxy -> JMeter Process
      const runtimeHeaders = targetApp.builtIn
        ? {}
        : appConfigService.resolveRuntimeHeaders(targetApp);
      const headerPropEntries = [];
      let headerIdx = 0;
      for (const [headerName, headerValue] of Object.entries(runtimeHeaders)) {
        const propName = `PEDP_CUSTOM_HEADER_${headerIdx}`;
        headerIdx += 1;
        secretProps[propName] = headerValue;
        headerPropEntries.push({ headerName, propName });
      }

      const compiled = compileExecutionContractToJmx({
        executionContract: params.compiledPlan.executionContract,
        journeys: params.compiledPlan.journeys || [],
        datasets: params.compiledPlan.datasets || [],
        headerPropEntries,
        runDir,
      });
      for (const tf of compiled.tempFiles || []) {
        tempFiles.push(tf);
      }
      const compiledJmxPath = path.join(runDir, `.pedp-compiled-plan-${runId}.jmx`);
      fs.writeFileSync(compiledJmxPath, compiled.jmxXml, { encoding: 'utf8', mode: 0o600 });
      tempFiles.push(compiledJmxPath);
      effectiveJmxPath = compiledJmxPath;
    } else if (!targetApp.builtIn) {
      const runtimeHeaders = appConfigService.resolveRuntimeHeaders(targetApp);
      const headerPropEntries = [];
      let headerIdx = 0;
      for (const [headerName, headerValue] of Object.entries(runtimeHeaders)) {
        const propName = `PEDP_CUSTOM_HEADER_${headerIdx}`;
        headerIdx += 1;
        secretProps[propName] = headerValue;
        headerPropEntries.push({ headerName, propName });
      }
      const customJmxPath = path.join(runDir, `.pedp-custom-plan-${runId}.jmx`);
      fs.writeFileSync(
        customJmxPath,
        buildCustomTargetJmx({ targetApp, scenario, headerPropEntries }),
        { encoding: 'utf8', mode: 0o600 }
      );
      tempFiles.push(customJmxPath);
      effectiveJmxPath = customJmxPath;
    } else {
      if (!fs.existsSync(effectiveJmxPath)) {
        throw new AppError(
          `JMeter test plan not found: ${effectiveJmxPath}`,
          500,
          'TestPlanNotFound'
        );
      }

      // Optional Datadog Backend Listener activation without writing API key to argv or tracked files
      if (process.env.DD_JMETER_ENABLED !== 'false' && process.env.DD_API_KEY) {
        const ddJmxPath = path.join(runDir, `.pedp-dd-plan-${runId}.jmx`);
        const rawJmx = fs.readFileSync(effectiveJmxPath, 'utf8');
        const enabledJmx = rawJmx.replace(
          'testname="Datadog Backend Listener" enabled="false"',
          'testname="Datadog Backend Listener" enabled="true"'
        );
        fs.writeFileSync(ddJmxPath, enabledJmx, { encoding: 'utf8', mode: 0o600 });
        tempFiles.push(ddJmxPath);
        effectiveJmxPath = ddJmxPath;

        const ddSite = process.env.DD_SITE || config.datadog.site || 'datadoghq.com';
        props.DD_API_URL = `https://api.${ddSite}/api/`;
        props.DD_LOG_INTAKE_URL = `https://http-intake.logs.${ddSite}/v1/input/`;
        secretProps.DD_API_KEY = process.env.DD_API_KEY;
      }
    }

    const runPropsPath = path.join(runDir, `.pedp-run-${runId}.properties`);
    fs.writeFileSync(runPropsPath, serializeJavaProperties(props), {
      encoding: 'utf8',
      mode: 0o600,
    });
    tempFiles.push(runPropsPath);

    let secretPropsPath = null;
    if (Object.keys(secretProps).length > 0) {
      secretPropsPath = path.join(runDir, `.pedp-secrets-${runId}.properties`);
      fs.writeFileSync(secretPropsPath, serializeJavaProperties(secretProps), {
        encoding: 'utf8',
        mode: 0o600,
      });
      tempFiles.push(secretPropsPath);
    }

    // Build safe command + argument array (never shell-interpolated!)
    let command;
    let args;
    const baseJvmArgs =
      process.env.JMETER_JVM_ARGS ||
      '-Xms256m -Xmx1024m -XX:+UseG1GC -Djava.awt.headless=true';
    const proxyJvmArgList = egressProxy
      ? [
          `-Dhttp.proxyHost=${egressProxy.host}`,
          `-Dhttp.proxyPort=${egressProxy.port}`,
          `-Dhttps.proxyHost=${egressProxy.host}`,
          `-Dhttps.proxyPort=${egressProxy.port}`,
          '-Dhttp.nonProxyHosts=nonproxy.invalid',
        ]
      : [];
    const controlledEnv = {
      PATH: process.env.PATH || '',
      HOME: process.env.HOME || process.env.USERPROFILE || '',
      JAVA_HOME: process.env.JAVA_HOME || '',
      JMETER_HOME: process.env.JMETER_HOME || '',
      JVM_ARGS: [baseJvmArgs, ...proxyJvmArgList].join(' '),
    };

    if (executionMode === 'script') {
      const scriptPath = path.join(scriptsDir, 'run-test.sh');
      command = process.env.PEDP_BASH_BIN || 'bash';
      args = [scriptPath, scenario.id];
      Object.assign(controlledEnv, {
        ...props,
        RUN_ID: runId,
        JMETER_BASE: path.resolve(testPlansDir, '..'),
        TEST_PLANS_DIR: testPlansDir,
        DATA_DIR: dataDir,
        RESULTS_BASE_DIR: path.dirname(runDir),
        ...(secretPropsPath ? { CUSTOM_SECRET_PROPS_FILE: secretPropsPath } : {}),
      });
    } else {
      // Default: direct non-GUI Apache JMeter invocation via safe argv array
      const jmeterArgs = [
        '-n',
        '-t',
        effectiveJmxPath,
        '-l',
        jtlPath,
        '-j',
        logPath,
        '-e',
        '-o',
        htmlReportDir,
        '-q',
        runPropsPath,
      ];
      if (secretPropsPath) {
        jmeterArgs.push('-q', secretPropsPath);
      }
      if (egressProxy) {
        // Explicit JMeter CLI proxy flags (-H host -P port -N nonproxy.invalid ensures no host bypasses proxy)
        jmeterArgs.push(
          '-H',
          egressProxy.host,
          '-P',
          String(egressProxy.port),
          '-N',
          'nonproxy.invalid'
        );
      }

      // On Windows, spawn Java directly against ApacheJMeter.jar (shell: false) to avoid
      // Node 22 EINVAL on .bat scripts and ensure cancellation kills the actual JVM PID.
      const winDirect =
        spawnImpl === spawn ? resolveDirectJavaJMeterOnWindows(jmeterBin) : null;
      if (winDirect) {
        command = winDirect.command;
        args = [
          ...winDirect.prefixArgs.slice(0, -2),
          ...proxyJvmArgList,
          ...winDirect.prefixArgs.slice(-2),
          ...jmeterArgs,
        ];
      } else {
        command = jmeterBin;
        args = jmeterArgs;
      }
    }

    const useProcessGroup = process.platform !== 'win32';
    const child = spawnImpl(command, args, {
      cwd: runDir,
      env: controlledEnv,
      shell: false,
      detached: useProcessGroup,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // Write active PID marker for orphan detection if the backend terminates unexpectedly
    const processStartedAt = new Date().toISOString();
    const processFingerprint = runId;
    const pidMarkerPath = path.join(runDir, `.pedp-pid-${runId}.json`);
    if (Number.isInteger(child.pid) && child.pid > 0) {
      try {
        fs.writeFileSync(
          pidMarkerPath,
          JSON.stringify({
            runId,
            pid: child.pid,
            processFingerprint,
            egressProxyPort: egressProxy?.port ?? null,
            startedAt: processStartedAt,
          }),
          { encoding: 'utf8', mode: 0o600 }
        );
        tempFiles.push(pidMarkerPath);
      } catch (_) {
        // Non-fatal if marker cannot be written
      }
    }

    let stderrTail = '';
    let stdoutTail = '';
    let exited = false;
    let forceKillTimer = null;

    const terminateProcess = (signal) => {
      if (exited) return;
      if (useProcessGroup && Number.isInteger(child.pid) && child.pid > 0) {
        try {
          killImpl(-child.pid, signal);
          return;
        } catch (err) {
          if (err && err.code !== 'ESRCH') {
            // Fall through to direct child.kill below
          }
        }
      }
      // On Windows SIGKILL escalation, also invoke taskkill /T /F when spawning real processes
      // to terminate any child JVM tree cleanly without shell interpolation.
      if (
        process.platform === 'win32' &&
        signal === 'SIGKILL' &&
        spawnImpl === spawn &&
        Number.isInteger(child.pid) &&
        child.pid > 0
      ) {
        try {
          const tk = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            shell: false,
            stdio: 'ignore',
          });
          tk.unref?.();
        } catch (_) {
          // Fall back to direct child.kill
        }
      }
      if (typeof child.kill === 'function') {
        try {
          child.kill(signal);
        } catch (_) {
          // Process may have already exited
        }
      }
    };

    // Emergency synchronous cleanup hook if backend Node process exits abruptly while JMeter runs
    const onProcessExit = () => {
      terminateProcess('SIGKILL');
      cleanupTempFiles();
    };
    process.once('exit', onProcessExit);

    const appendTail = (current, chunk) => {
      const combined = current + String(chunk || '');
      return combined.length > MAX_STDERR_TAIL_BYTES
        ? combined.slice(-MAX_STDERR_TAIL_BYTES)
        : combined;
    };

    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (chunk) => {
        stdoutTail = appendTail(stdoutTail, chunk);
      });
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (chunk) => {
        stderrTail = appendTail(stderrTail, chunk);
      });
    }

    const clearKillTimer = () => {
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
    };

    const completionPromise = new Promise((resolve) => {
      let settled = false;
      const finish = async (outcome) => {
        if (settled) return;
        settled = true;
        exited = true;
        clearKillTimer();
        process.removeListener('exit', onProcessExit);
        const egressSecurity = egressProxy ? egressProxy.getStats() : null;
        if (egressProxy) {
          await egressProxy.close().catch(() => {});
          egressProxy = null;
        }
        cleanupTempFiles();
        resolve({
          ...outcome,
          egressSecurity,
          stdoutTail: redactSensitiveText(stdoutTail),
          stderrTail: redactSensitiveText(stderrTail),
        });
      };

      child.once('error', (err) => {
        finish({
          exitCode: null,
          signal: null,
          spawnError: redactSensitiveText(err.message),
        });
      });

      child.once('close', (code, signal) => {
        finish({
          exitCode: code,
          signal: signal || null,
          spawnError: null,
        });
      });
    });

    const cancel = () => {
      if (exited) return;
      terminateProcess('SIGTERM');
      if (!forceKillTimer && forceKillAfterMs > 0) {
        forceKillTimer = setTimeout(() => {
          terminateProcess('SIGKILL');
        }, forceKillAfterMs);
        if (typeof forceKillTimer.unref === 'function') {
          forceKillTimer.unref();
        }
      }
    };

    const forceShutdown = async () => {
      clearKillTimer();
      terminateProcess('SIGKILL');
      process.removeListener('exit', onProcessExit);
      if (egressProxy) {
        await egressProxy.close().catch(() => {});
        egressProxy = null;
      }
      cleanupTempFiles();
    };

    return {
      pid: child.pid ?? null,
      processStartedAt,
      processFingerprint,
      command,
      args,
      jtlPath,
      htmlReportDir,
      logPath,
      executionMode,
      pinnedIp: authorization.pinnedIp,
      egressProxyPort: egressProxy ? egressProxy.port : null,
      authorizedTargetMeta: {
        origin: authorization.parsedUrl.origin,
        pinnedIp: authorization.pinnedIp || null,
      },
      tempFiles: [...tempFiles],
      completionPromise,
      cancel,
      forceShutdown,
      cleanupTempFiles,
    };
  } catch (err) {
    if (egressProxy) {
      await egressProxy.close().catch(() => {});
      egressProxy = null;
    }
    cleanupTempFiles();
    throw err;
  }
}

module.exports = {
  ALLOWED_SCENARIO_PLANS,
  buildScenarioProperties,
  buildCustomTargetJmx,
  serializeJavaProperties,
  detectOrphanedProcesses,
  launchJMeterRun,
};
