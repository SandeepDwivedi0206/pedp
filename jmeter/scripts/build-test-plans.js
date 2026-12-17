#!/usr/bin/env node
/**
 * PEDP JMeter Test Plan Builder (JMeter 5.6.3)
 *
 * Generates the 6 enterprise JMX test plans in jmeter/test-plans/:
 *   1. smoke-test.jmx            (Scenario A: 1-5 VUs, 60s, full endpoint verification)
 *   2. load-test.jmx             (Scenario B: 50 VUs, 300s, steady-state performance)
 *   3. stress-test.jmx           (Scenario C: 50 -> 200 VUs stepped ramp + safety threshold guard)
 *   4. spike-test.jmx            (Scenario D: baseline + rapid spike + recovery observation)
 *   5. endurance-test.jmx        (Scenario E: 30-min controlled soak + health/metrics polling)
 *   6. billing-workflow-test.jmx (Scenario F: weighted mixed billing workload)
 *
 * All test parameters (users, ramp-up, duration, think time, target host/port,
 * API weights, safety thresholds, Datadog tags) are externalized via __P().
 * Zero secrets are ever written into JMX files.
 */

const fs = require('fs');
const path = require('path');

const OUT_DIR = path.resolve(__dirname, '..', 'test-plans');

function xmlEscape(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildTestPlanHeader(planName, comment) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3">
  <hashTree>
    <TestPlan guiclass="TestPlanGui" testclass="TestPlan" testname="${xmlEscape(planName)}" enabled="true">
      <stringProp name="TestPlan.comments">${xmlEscape(comment)}</stringProp>
      <boolProp name="TestPlan.functional_mode">false</boolProp>
      <boolProp name="TestPlan.tearDown_on_shutdown">true</boolProp>
      <boolProp name="TestPlan.serialize_threadgroups">false</boolProp>
      <elementProp name="TestPlan.user_defined_variables" elementType="Arguments" guiclass="ArgumentsPanel" testclass="Arguments" testname="User Defined Variables" enabled="true">
        <collectionProp name="Arguments.arguments"/>
      </elementProp>
    </TestPlan>
    <hashTree>`;
}

function buildTestPlanFooter() {
  return `    </hashTree>
  </hashTree>
</jmeterTestPlan>
`;
}

function buildHttpDefaults() {
  return `      <ConfigTestElement guiclass="HttpDefaultsGui" testclass="ConfigTestElement" testname="HTTP Request Defaults" enabled="true">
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
      <hashTree/>`;
}

function buildHeaderManager(scenarioName, testType) {
  return `      <HeaderManager guiclass="HeaderPanel" testclass="HeaderManager" testname="HTTP Header Manager" enabled="true">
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
            <stringProp name="Header.value">\${__P(SCENARIO_NAME,${xmlEscape(scenarioName)})}</stringProp>
          </elementProp>
          <elementProp name="" elementType="Header">
            <stringProp name="Header.name">X-PEDP-Test-Type</stringProp>
            <stringProp name="Header.value">\${__P(TEST_TYPE,${xmlEscape(testType)})}</stringProp>
          </elementProp>
          <elementProp name="" elementType="Header">
            <stringProp name="Header.name">X-PEDP-Run-Id</stringProp>
            <stringProp name="Header.value">\${__P(TEST_RUN_ID,local)}</stringProp>
          </elementProp>
        </collectionProp>
      </HeaderManager>
      <hashTree/>`;
}

function buildCsvDataSet(name, filename, variableNames) {
  return `      <CSVDataSet guiclass="TestBeanGUI" testclass="CSVDataSet" testname="${xmlEscape(name)}" enabled="true">
        <stringProp name="delimiter">,</stringProp>
        <stringProp name="fileEncoding">UTF-8</stringProp>
        <stringProp name="filename">\${__P(DATA_DIR,data)}/${xmlEscape(filename)}</stringProp>
        <boolProp name="ignoreFirstLine">true</boolProp>
        <boolProp name="quotedData">false</boolProp>
        <boolProp name="recycle">true</boolProp>
        <stringProp name="shareMode">shareMode.all</stringProp>
        <boolProp name="stopThread">false</boolProp>
        <stringProp name="variableNames">${xmlEscape(variableNames)}</stringProp>
      </CSVDataSet>
      <hashTree/>`;
}

function buildAllCsvDataSets() {
  return [
    buildCsvDataSet(
      'CSV Data Set - Claims Lookup',
      'claims-lookup.csv',
      'claimId,lookupAccountId,lookupFunderId,lookupProviderId,lookupBillingCode,lookupClaimStatus,page,limit,sortBy'
    ),
    buildCsvDataSet(
      'CSV Data Set - Billing Payloads',
      'billing-payloads.csv',
      'payloadAccountId,payloadFunderId,payloadProviderId,payloadBillingCode,payloadClaimAmount,payloadUpdatedStatus,payloadPaymentAmount,payloadPaymentStatus,payloadSubmissionDate,payloadPaymentDate'
    ),
    buildCsvDataSet(
      'CSV Data Set - Report Filters',
      'report-filters.csv',
      'reportFromDate,reportToDate,reportFunderId'
    ),
  ].join('\n');
}

function buildConstantTimer(defaultMs = 500, propName = 'THINK_TIME_MS') {
  return `        <ConstantTimer guiclass="ConstantTimerGui" testclass="ConstantTimer" testname="Think Time (Constant Timer)" enabled="true">
          <stringProp name="ConstantTimer.delay">\${__P(${propName},${defaultMs})}</stringProp>
        </ConstantTimer>
        <hashTree/>`;
}

function buildResponseAssertion(name, field, patterns, matchType = 16) {
  // field: "Assertion.response_code" | "Assertion.response_data"
  // matchType: 8 = Equals, 16 = Substring, 2 = Contains (regex)
  const items = patterns
    .map((p, i) => `            <stringProp name="${1000 + i}">${xmlEscape(p)}</stringProp>`)
    .join('\n');
  return `          <ResponseAssertion guiclass="AssertionGui" testclass="ResponseAssertion" testname="${xmlEscape(name)}" enabled="true">
            <collectionProp name="Asserion.test_strings">
${items}
            </collectionProp>
            <stringProp name="Assertion.custom_message"></stringProp>
            <stringProp name="Assertion.test_field">${field}</stringProp>
            <boolProp name="Assertion.assume_success">false</boolProp>
            <intProp name="Assertion.test_type">${matchType}</intProp>
          </ResponseAssertion>
          <hashTree/>`;
}

function buildJsonExtractor(name, varName, jsonPath, defaultValue) {
  return `          <JSONPostProcessor guiclass="JSONPostProcessorGui" testclass="JSONPostProcessor" testname="${xmlEscape(name)}" enabled="true">
            <stringProp name="JSONPostProcessor.referenceNames">${xmlEscape(varName)}</stringProp>
            <stringProp name="JSONPostProcessor.jsonPathExprs">${xmlEscape(jsonPath)}</stringProp>
            <stringProp name="JSONPostProcessor.match_numbers">1</stringProp>
            <stringProp name="JSONPostProcessor.defaultValues">${xmlEscape(defaultValue)}</stringProp>
          </JSONPostProcessor>
          <hashTree/>`;
}

function buildHttpSampler({ name, method, path: reqPath, body = null, children = [] }) {
  const bodyBlock = body
    ? `          <boolProp name="HTTPSampler.postBodyRaw">true</boolProp>
          <elementProp name="HTTPsampler.Arguments" elementType="Arguments">
            <collectionProp name="Arguments.arguments">
              <elementProp name="" elementType="HTTPArgument">
                <boolProp name="HTTPArgument.always_encode">false</boolProp>
                <stringProp name="Argument.value">${xmlEscape(body)}</stringProp>
                <stringProp name="Argument.metadata">=</stringProp>
              </elementProp>
            </collectionProp>
          </elementProp>`
    : `          <elementProp name="HTTPsampler.Arguments" elementType="Arguments" guiclass="HTTPArgumentsPanel" testclass="Arguments" testname="User Defined Variables" enabled="true">
            <collectionProp name="Arguments.arguments"/>
          </elementProp>`;

  const childTree = children.length > 0
    ? `        <hashTree>\n${children.join('\n')}\n        </hashTree>`
    : `        <hashTree/>`;

  return `        <HTTPSamplerProxy guiclass="HttpTestSampleGui" testclass="HTTPSamplerProxy" testname="${xmlEscape(name)}" enabled="true">
${bodyBlock}
          <stringProp name="HTTPSampler.path">${xmlEscape(reqPath)}</stringProp>
          <stringProp name="HTTPSampler.method">${method}</stringProp>
          <boolProp name="HTTPSampler.follow_redirects">true</boolProp>
          <boolProp name="HTTPSampler.auto_redirects">false</boolProp>
          <boolProp name="HTTPSampler.use_keepalive">true</boolProp>
          <boolProp name="HTTPSampler.DO_MULTIPART_POST">false</boolProp>
        </HTTPSamplerProxy>
${childTree}`;
}

function buildTransactionController(name, children) {
  return `        <TransactionController guiclass="TransactionControllerGui" testclass="TransactionController" testname="${xmlEscape(name)}" enabled="true">
          <boolProp name="TransactionController.includeTimers">false</boolProp>
          <boolProp name="TransactionController.parent">false</boolProp>
        </TransactionController>
        <hashTree>
${children.join('\n')}
        </hashTree>`;
}

function buildThroughputController(name, propName, defaultPercent, children) {
  return `        <ThroughputController guiclass="ThroughputControllerGui" testclass="ThroughputController" testname="${xmlEscape(name)}" enabled="true">
          <intProp name="ThroughputController.style">1</intProp>
          <boolProp name="ThroughputController.perThread">false</boolProp>
          <intProp name="ThroughputController.maxThroughput">1</intProp>
          <stringProp name="ThroughputController.percentThroughput">\${__P(${propName},${defaultPercent})}</stringProp>
        </ThroughputController>
        <hashTree>
${children.join('\n')}
        </hashTree>`;
}

// Reusable Billing API Transaction Builders
function txHealthCheck() {
  return buildTransactionController('TX_01_Health_Check', [
    buildHttpSampler({
      name: 'GET /health',
      method: 'GET',
      path: '/health',
      children: [
        buildResponseAssertion('Assert HTTP 200', 'Assertion.response_code', ['200'], 8),
        buildResponseAssertion('Assert Health OK', 'Assertion.response_data', ['"status":"ok"'], 16),
      ],
    }),
  ]);
}

function txClaimsRetrieval() {
  return buildTransactionController('TX_02_Claims_Retrieval', [
    buildHttpSampler({
      name: 'GET /api/claims (Paginated Filter)',
      method: 'GET',
      path: '/api/claims?page=${page}&limit=${limit}&claimStatus=${lookupClaimStatus}&sortBy=${sortBy}&sortOrder=desc',
      children: [
        buildResponseAssertion('Assert HTTP 200', 'Assertion.response_code', ['200'], 8),
        buildResponseAssertion('Assert Pagination JSON', 'Assertion.response_data', ['"data"', '"pagination"'], 16),
      ],
    }),
    buildHttpSampler({
      name: 'GET /api/claims/:id (Detail Lookup)',
      method: 'GET',
      path: '/api/claims/${claimId}',
      children: [
        buildResponseAssertion('Assert HTTP 200', 'Assertion.response_code', ['200'], 8),
        buildResponseAssertion('Assert Claim Detail JSON', 'Assertion.response_data', ['"claimId"', '"remainingBalance"'], 16),
      ],
    }),
  ]);
}

function txClaimWriteLifecycle() {
  const createBody = JSON.stringify({
    accountId: '${payloadAccountId}',
    funderId: '${payloadFunderId}',
    providerId: '${payloadProviderId}',
    billingCode: '${payloadBillingCode}',
    claimAmount: 999.99,
    claimStatus: 'SUBMITTED',
    submissionDate: '${payloadSubmissionDate}',
  }).replace('999.99', '${payloadClaimAmount}');

  const updateBody = JSON.stringify({
    claimStatus: '${payloadUpdatedStatus}',
  });

  return buildTransactionController('TX_03_Claim_Create_And_Update', [
    buildHttpSampler({
      name: 'POST /api/claims',
      method: 'POST',
      path: '/api/claims',
      body: createBody,
      children: [
        buildResponseAssertion('Assert HTTP 201', 'Assertion.response_code', ['201'], 8),
        buildResponseAssertion('Assert Created Claim', 'Assertion.response_data', ['"claimId"', '"SUBMITTED"'], 16),
        buildJsonExtractor('Extract createdClaimId', 'createdClaimId', '$.data.claimId', 'CLM-SYN-000001'),
      ],
    }),
    buildHttpSampler({
      name: 'PUT /api/claims/:id',
      method: 'PUT',
      path: '/api/claims/${createdClaimId}',
      body: updateBody,
      children: [
        buildResponseAssertion('Assert HTTP 200', 'Assertion.response_code', ['200'], 8),
        buildResponseAssertion('Assert Updated Claim', 'Assertion.response_data', ['"claimId"'], 16),
      ],
    }),
  ]);
}

function txPaymentsRetrieval() {
  return buildTransactionController('TX_04_Payments_Retrieval', [
    buildHttpSampler({
      name: 'GET /api/payments (Paginated)',
      method: 'GET',
      path: '/api/payments?page=${page}&limit=${limit}&sortBy=paymentDate&sortOrder=desc',
      children: [
        buildResponseAssertion('Assert HTTP 200', 'Assertion.response_code', ['200'], 8),
        buildResponseAssertion('Assert Payments JSON', 'Assertion.response_data', ['"data"', '"pagination"'], 16),
      ],
    }),
  ]);
}

function txPaymentCreation() {
  const claimBody = JSON.stringify({
    accountId: '${payloadAccountId}',
    funderId: '${payloadFunderId}',
    providerId: '${payloadProviderId}',
    billingCode: '${payloadBillingCode}',
    claimAmount: 999.99,
    claimStatus: 'APPROVED',
    submissionDate: '${payloadSubmissionDate}',
  }).replace('999.99', '${payloadClaimAmount}');

  const paymentBody = JSON.stringify({
    claimId: '${payableClaimId}',
    paymentAmount: 888.88,
    paymentStatus: '${payloadPaymentStatus}',
    paymentDate: '${payloadPaymentDate}',
  }).replace('888.88', '${payloadPaymentAmount}');

  return buildTransactionController('TX_05_Payment_Processing', [
    buildHttpSampler({
      name: 'POST /api/claims (Prepare Payable Claim)',
      method: 'POST',
      path: '/api/claims',
      body: claimBody,
      children: [
        buildResponseAssertion('Assert HTTP 201', 'Assertion.response_code', ['201'], 8),
        buildJsonExtractor('Extract payableClaimId', 'payableClaimId', '$.data.claimId', 'CLM-SYN-000001'),
      ],
    }),
    buildHttpSampler({
      name: 'POST /api/payments',
      method: 'POST',
      path: '/api/payments',
      body: paymentBody,
      children: [
        buildResponseAssertion('Assert HTTP 201', 'Assertion.response_code', ['201'], 8),
        buildResponseAssertion('Assert Payment & Claim Summary', 'Assertion.response_data', ['"paymentId"', '"claimSummary"'], 16),
      ],
    }),
  ]);
}

function txFinancialReport() {
  return buildTransactionController('TX_06_Financial_Report', [
    buildHttpSampler({
      name: 'GET /api/reports/financial',
      method: 'GET',
      path: '/api/reports/financial?fromDate=${reportFromDate}&toDate=${reportToDate}&funderId=${reportFunderId}',
      children: [
        buildResponseAssertion('Assert HTTP 200', 'Assertion.response_code', ['200'], 8),
        buildResponseAssertion('Assert Report Summary', 'Assertion.response_data', ['"summary"', '"claimsByStatus"'], 16),
      ],
    }),
  ]);
}

function txMetricsSnapshot() {
  return buildTransactionController('TX_07_Metrics_Snapshot', [
    buildHttpSampler({
      name: 'GET /api/metrics',
      method: 'GET',
      path: '/api/metrics',
      children: [
        buildResponseAssertion('Assert HTTP 200', 'Assertion.response_code', ['200'], 8),
        buildResponseAssertion('Assert Metrics Payload', 'Assertion.response_data', ['"http"', '"database"'], 16),
      ],
    }),
  ]);
}

function buildWeightedBillingMix(weights = {}) {
  const w = {
    claimRead: weights.claimRead ?? 40,
    claimWrite: weights.claimWrite ?? 15,
    paymentRead: weights.paymentRead ?? 20,
    paymentWrite: weights.paymentWrite ?? 10,
    financialReport: weights.financialReport ?? 15,
  };

  return [
    buildThroughputController('Weight - Claims Retrieval', 'WEIGHT_CLAIM_READ', w.claimRead, [
      txClaimsRetrieval(),
    ]),
    buildThroughputController('Weight - Claim Create & Update', 'WEIGHT_CLAIM_WRITE', w.claimWrite, [
      txClaimWriteLifecycle(),
    ]),
    buildThroughputController('Weight - Payments Retrieval', 'WEIGHT_PAYMENT_READ', w.paymentRead, [
      txPaymentsRetrieval(),
    ]),
    buildThroughputController('Weight - Payment Creation', 'WEIGHT_PAYMENT_WRITE', w.paymentWrite, [
      txPaymentCreation(),
    ]),
    buildThroughputController('Weight - Financial Reports', 'WEIGHT_FINANCIAL_REPORT', w.financialReport, [
      txFinancialReport(),
    ]),
  ];
}

function buildThreadGroup({
  name,
  usersExpr,
  rampUpExpr,
  durationExpr,
  delayExpr = '0',
  onSampleError = 'continue',
  children,
}) {
  return `      <ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="${xmlEscape(name)}" enabled="true">
        <stringProp name="ThreadGroup.on_sample_error">${onSampleError}</stringProp>
        <elementProp name="ThreadGroup.main_controller" elementType="LoopController" guiclass="LoopControlPanel" testclass="LoopController" testname="Loop Controller" enabled="true">
          <intProp name="LoopController.loops">-1</intProp>
          <boolProp name="LoopController.continue_forever">false</boolProp>
        </elementProp>
        <stringProp name="ThreadGroup.num_threads">${xmlEscape(usersExpr)}</stringProp>
        <stringProp name="ThreadGroup.ramp_time">${xmlEscape(rampUpExpr)}</stringProp>
        <boolProp name="ThreadGroup.delayedStart">false</boolProp>
        <boolProp name="ThreadGroup.scheduler">true</boolProp>
        <stringProp name="ThreadGroup.duration">${xmlEscape(durationExpr)}</stringProp>
        <stringProp name="ThreadGroup.delay">${xmlEscape(delayExpr)}</stringProp>
        <boolProp name="ThreadGroup.same_user_on_next_iteration">true</boolProp>
      </ThreadGroup>
      <hashTree>
${children.join('\n')}
      </hashTree>`;
}

function buildSafetyThresholdGuard() {
  const groovyScript = `
import java.util.concurrent.atomic.AtomicLong

def total = props.get("pedp.guard.total")
if (total == null) {
    synchronized (props) {
        if (props.get("pedp.guard.total") == null) {
            props.put("pedp.guard.total", new AtomicLong(0L))
            props.put("pedp.guard.errors", new AtomicLong(0L))
            props.put("pedp.guard.latencySum", new AtomicLong(0L))
            props.put("pedp.guard.tripped", "false")
        }
    }
}

if ("true".equals(props.get("pedp.guard.tripped"))) {
    return
}

long sampleCount = ((AtomicLong) props.get("pedp.guard.total")).incrementAndGet()
long errCount = prev.isSuccessful()
    ? ((AtomicLong) props.get("pedp.guard.errors")).get()
    : ((AtomicLong) props.get("pedp.guard.errors")).incrementAndGet()
long latencySum = ((AtomicLong) props.get("pedp.guard.latencySum")).addAndGet(prev.getTime())

long minSamples = Long.parseLong(props.getProperty("SAFETY_MIN_SAMPLES", "100"))
double maxErrorPct = Double.parseDouble(props.getProperty("MAX_ERROR_RATE_PCT", "15.0"))
double maxAvgLatencyMs = Double.parseDouble(props.getProperty("MAX_AVG_LATENCY_MS", "5000.0"))

if (sampleCount >= minSamples && sampleCount % 25 == 0) {
    double errPct = (errCount * 100.0) / sampleCount
    double avgMs = (latencySum * 1.0) / sampleCount
    if (errPct > maxErrorPct || avgMs > maxAvgLatencyMs) {
        props.put("pedp.guard.tripped", "true")
        log.warn(String.format(
            "[PEDP-SAFETY-GUARD] Breaking point threshold reached after %d samples: errorRate=%.2f%% (limit=%.2f%%), avgLatency=%.1fms (limit=%.1fms). Stopping test cleanly.",
            sampleCount, errPct, maxErrorPct, avgMs, maxAvgLatencyMs
        ))
        ctx.getEngine().askThreadsToStop()
    }
}
`.trim();

  return `      <JSR223PostProcessor guiclass="TestBeanGUI" testclass="JSR223PostProcessor" testname="Safety Threshold Guard (Breaking Point Stop)" enabled="true">
        <stringProp name="cacheKey">true</stringProp>
        <stringProp name="filename"></stringProp>
        <stringProp name="parameters"></stringProp>
        <stringProp name="script">${xmlEscape(groovyScript)}</stringProp>
        <stringProp name="scriptLanguage">groovy</stringProp>
      </JSR223PostProcessor>
      <hashTree/>`;
}

function buildListeners(scenarioName, testType) {
  const customTags = `environment:\${__P(DD_ENV,performance-demo)},application:\${__P(DD_APP,sample-billing)},test_type:\${__P(TEST_TYPE,${testType})},scenario:\${__P(SCENARIO_NAME,${scenarioName})},test_run_id:\${__P(TEST_RUN_ID,local)}`;

  return `      <ResultCollector guiclass="StatVisualizer" testclass="ResultCollector" testname="Aggregate Report" enabled="false">
        <boolProp name="ResultCollector.error_logging">false</boolProp>
        <objProp>
          <name>saveConfig</name>
          <value class="SampleSaveConfiguration">
            <time>true</time>
            <latency>true</latency>
            <timestamp>true</timestamp>
            <success>true</success>
            <label>true</label>
            <code>true</code>
            <message>true</message>
            <threadName>true</threadName>
            <dataType>true</dataType>
            <encoding>false</encoding>
            <assertions>true</assertions>
            <subresults>true</subresults>
            <responseData>false</responseData>
            <samplerData>false</samplerData>
            <xml>false</xml>
            <fieldNames>true</fieldNames>
            <responseHeaders>false</responseHeaders>
            <requestHeaders>false</requestHeaders>
            <responseDataOnError>false</responseDataOnError>
            <saveAssertionResultsFailureMessage>true</saveAssertionResultsFailureMessage>
            <assertionsResultsToSave>0</assertionsResultsToSave>
            <bytes>true</bytes>
            <sentBytes>true</sentBytes>
            <url>true</url>
            <threadCounts>true</threadCounts>
            <idleTime>true</idleTime>
            <connectTime>true</connectTime>
          </value>
        </objProp>
        <stringProp name="filename"></stringProp>
      </ResultCollector>
      <hashTree/>
      <ResultCollector guiclass="SummaryReport" testclass="ResultCollector" testname="Summary Report" enabled="false">
        <boolProp name="ResultCollector.error_logging">false</boolProp>
        <objProp>
          <name>saveConfig</name>
          <value class="SampleSaveConfiguration">
            <time>true</time>
            <latency>true</latency>
            <timestamp>true</timestamp>
            <success>true</success>
            <label>true</label>
            <code>true</code>
            <message>true</message>
            <threadName>true</threadName>
            <dataType>true</dataType>
            <encoding>false</encoding>
            <assertions>true</assertions>
            <subresults>true</subresults>
            <responseData>false</responseData>
            <samplerData>false</samplerData>
            <xml>false</xml>
            <fieldNames>true</fieldNames>
            <responseHeaders>false</responseHeaders>
            <requestHeaders>false</requestHeaders>
            <responseDataOnError>false</responseDataOnError>
            <saveAssertionResultsFailureMessage>true</saveAssertionResultsFailureMessage>
            <assertionsResultsToSave>0</assertionsResultsToSave>
            <bytes>true</bytes>
            <sentBytes>true</sentBytes>
            <url>true</url>
            <threadCounts>true</threadCounts>
            <idleTime>true</idleTime>
            <connectTime>true</connectTime>
          </value>
        </objProp>
        <stringProp name="filename"></stringProp>
      </ResultCollector>
      <hashTree/>
      <BackendListener guiclass="BackendListenerGui" testclass="BackendListener" testname="Datadog Backend Listener" enabled="false">
        <elementProp name="arguments" elementType="Arguments" guiclass="ArgumentsPanel" testclass="Arguments" enabled="true">
          <collectionProp name="Arguments.arguments">
            <elementProp name="apiKey" elementType="Argument">
              <stringProp name="Argument.name">apiKey</stringProp>
              <stringProp name="Argument.value">\${__P(DD_API_KEY,)}</stringProp>
              <stringProp name="Argument.metadata">=</stringProp>
            </elementProp>
            <elementProp name="datadogUrl" elementType="Argument">
              <stringProp name="Argument.name">datadogUrl</stringProp>
              <stringProp name="Argument.value">\${__P(DD_API_URL,https://api.datadoghq.com/api/)}</stringProp>
              <stringProp name="Argument.metadata">=</stringProp>
            </elementProp>
            <elementProp name="logIntakeUrl" elementType="Argument">
              <stringProp name="Argument.name">logIntakeUrl</stringProp>
              <stringProp name="Argument.value">\${__P(DD_LOG_INTAKE_URL,https://http-intake.logs.datadoghq.com/v1/input/)}</stringProp>
              <stringProp name="Argument.metadata">=</stringProp>
            </elementProp>
            <elementProp name="metricsMaxBatchSize" elementType="Argument">
              <stringProp name="Argument.name">metricsMaxBatchSize</stringProp>
              <stringProp name="Argument.value">\${__P(DD_METRICS_BATCH_SIZE,200)}</stringProp>
              <stringProp name="Argument.metadata">=</stringProp>
            </elementProp>
            <elementProp name="logsBatchSize" elementType="Argument">
              <stringProp name="Argument.name">logsBatchSize</stringProp>
              <stringProp name="Argument.value">\${__P(DD_LOGS_BATCH_SIZE,500)}</stringProp>
              <stringProp name="Argument.metadata">=</stringProp>
            </elementProp>
            <elementProp name="sendResultsAsLogs" elementType="Argument">
              <stringProp name="Argument.name">sendResultsAsLogs</stringProp>
              <stringProp name="Argument.value">\${__P(DD_SEND_LOGS,false)}</stringProp>
              <stringProp name="Argument.metadata">=</stringProp>
            </elementProp>
            <elementProp name="includeSubresults" elementType="Argument">
              <stringProp name="Argument.name">includeSubresults</stringProp>
              <stringProp name="Argument.value">false</stringProp>
              <stringProp name="Argument.metadata">=</stringProp>
            </elementProp>
            <elementProp name="excludeLogsResponseCodeRegex" elementType="Argument">
              <stringProp name="Argument.name">excludeLogsResponseCodeRegex</stringProp>
              <stringProp name="Argument.value">[123][0-5][0-9]</stringProp>
              <stringProp name="Argument.metadata">=</stringProp>
            </elementProp>
            <elementProp name="samplersRegex" elementType="Argument">
              <stringProp name="Argument.name">samplersRegex</stringProp>
              <stringProp name="Argument.value"></stringProp>
              <stringProp name="Argument.metadata">=</stringProp>
            </elementProp>
            <elementProp name="customTags" elementType="Argument">
              <stringProp name="Argument.name">customTags</stringProp>
              <stringProp name="Argument.value">${xmlEscape(customTags)}</stringProp>
              <stringProp name="Argument.metadata">=</stringProp>
            </elementProp>
            <elementProp name="statisticsCalculationMode" elementType="Argument">
              <stringProp name="Argument.name">statisticsCalculationMode</stringProp>
              <stringProp name="Argument.value">\${__P(DD_STATS_MODE,dashboard)}</stringProp>
              <stringProp name="Argument.metadata">=</stringProp>
            </elementProp>
          </collectionProp>
        </elementProp>
        <stringProp name="classname">org.datadog.jmeter.plugins.DatadogBackendClient</stringProp>
      </BackendListener>
      <hashTree/>`;
}

// ---------------------------------------------------------------------------
// Build all 6 JMeter Test Plans
// ---------------------------------------------------------------------------

function generateSmokeTest() {
  return [
    buildTestPlanHeader(
      'PEDP - Scenario A: Smoke Test',
      '1-5 VUs, 60s default. Verifies end-to-end availability and contract assertions across all Sample Billing API endpoints.'
    ),
    buildHttpDefaults(),
    buildHeaderManager('smoke', 'smoke'),
    buildAllCsvDataSets(),
    buildThreadGroup({
      name: 'Smoke Test Thread Group',
      usersExpr: '${__P(USERS,3)}',
      rampUpExpr: '${__P(RAMP_UP,5)}',
      durationExpr: '${__P(DURATION,60)}',
      children: [
        buildConstantTimer(500),
        buildThroughputController('Weight - Smoke Full Endpoint Coverage', 'WEIGHT_SMOKE_ALL', 100, [
          txHealthCheck(),
          txClaimsRetrieval(),
          txClaimWriteLifecycle(),
          txPaymentsRetrieval(),
          txPaymentCreation(),
          txFinancialReport(),
          txMetricsSnapshot(),
        ]),
      ],
    }),
    buildListeners('smoke', 'smoke'),
    buildTestPlanFooter(),
  ].join('\n');
}

function generateLoadTest() {
  return [
    buildTestPlanHeader(
      'PEDP - Scenario B: Load Test',
      '50 VUs, 300s default. Measures steady-state latency, throughput, and error rate under expected production-like billing traffic.'
    ),
    buildHttpDefaults(),
    buildHeaderManager('load', 'load'),
    buildAllCsvDataSets(),
    buildThreadGroup({
      name: 'Load Test Thread Group (Steady State)',
      usersExpr: '${__P(USERS,50)}',
      rampUpExpr: '${__P(RAMP_UP,30)}',
      durationExpr: '${__P(DURATION,300)}',
      children: [
        buildConstantTimer(400),
        ...buildWeightedBillingMix({
          claimRead: 40,
          claimWrite: 15,
          paymentRead: 20,
          paymentWrite: 10,
          financialReport: 15,
        }),
      ],
    }),
    buildListeners('load', 'load'),
    buildTestPlanFooter(),
  ].join('\n');
}

function generateStressTest() {
  const mix = buildWeightedBillingMix({
    claimRead: 35,
    claimWrite: 20,
    paymentRead: 15,
    paymentWrite: 15,
    financialReport: 15,
  });

  return [
    buildTestPlanHeader(
      'PEDP - Scenario C: Stress Test',
      'Gradually steps concurrency from 50 -> 100 -> 150 -> 200 VUs to identify breaking points, protected by a configurable Safety Threshold Guard.'
    ),
    buildHttpDefaults(),
    buildHeaderManager('stress', 'stress'),
    buildAllCsvDataSets(),
    buildThreadGroup({
      name: 'Stress Stage 1 (Base 50 VUs)',
      usersExpr: '${__P(STAGE1_USERS,50)}',
      rampUpExpr: '${__P(STAGE_RAMP_UP,20)}',
      durationExpr: '${__P(STAGE1_DURATION,360)}',
      delayExpr: '0',
      children: [buildConstantTimer(250), ...mix],
    }),
    buildThreadGroup({
      name: 'Stress Stage 2 (+50 VUs -> 100 Total)',
      usersExpr: '${__P(STAGE2_USERS,50)}',
      rampUpExpr: '${__P(STAGE_RAMP_UP,20)}',
      durationExpr: '${__P(STAGE2_DURATION,270)}',
      delayExpr: '${__P(STAGE2_DELAY,90)}',
      children: [buildConstantTimer(250), ...mix],
    }),
    buildThreadGroup({
      name: 'Stress Stage 3 (+50 VUs -> 150 Total)',
      usersExpr: '${__P(STAGE3_USERS,50)}',
      rampUpExpr: '${__P(STAGE_RAMP_UP,20)}',
      durationExpr: '${__P(STAGE3_DURATION,180)}',
      delayExpr: '${__P(STAGE3_DELAY,180)}',
      children: [buildConstantTimer(200), ...mix],
    }),
    buildThreadGroup({
      name: 'Stress Stage 4 (+50 VUs -> 200 Total)',
      usersExpr: '${__P(STAGE4_USERS,50)}',
      rampUpExpr: '${__P(STAGE_RAMP_UP,20)}',
      durationExpr: '${__P(STAGE4_DURATION,90)}',
      delayExpr: '${__P(STAGE4_DELAY,270)}',
      children: [buildConstantTimer(150), ...mix],
    }),
    buildSafetyThresholdGuard(),
    buildListeners('stress', 'stress'),
    buildTestPlanFooter(),
  ].join('\n');
}

function generateSpikeTest() {
  const mix = buildWeightedBillingMix({
    claimRead: 45,
    claimWrite: 15,
    paymentRead: 20,
    paymentWrite: 10,
    financialReport: 10,
  });

  return [
    buildTestPlanHeader(
      'PEDP - Scenario D: Spike Test',
      'Maintains steady baseline concurrency while injecting a sudden high-concurrency burst and observing post-spike recovery.'
    ),
    buildHttpDefaults(),
    buildHeaderManager('spike', 'spike'),
    buildAllCsvDataSets(),
    buildThreadGroup({
      name: 'Spike Baseline & Recovery Thread Group',
      usersExpr: '${__P(BASE_USERS,15)}',
      rampUpExpr: '${__P(BASE_RAMP_UP,10)}',
      durationExpr: '${__P(DURATION,240)}',
      delayExpr: '0',
      children: [buildConstantTimer(400), ...mix],
    }),
    buildThreadGroup({
      name: 'Spike Burst Thread Group',
      usersExpr: '${__P(SPIKE_USERS,120)}',
      rampUpExpr: '${__P(SPIKE_RAMP_UP,5)}',
      durationExpr: '${__P(SPIKE_DURATION,60)}',
      delayExpr: '${__P(SPIKE_DELAY,60)}',
      children: [buildConstantTimer(150), ...mix],
    }),
    buildListeners('spike', 'spike'),
    buildTestPlanFooter(),
  ].join('\n');
}

function generateEnduranceTest() {
  return [
    buildTestPlanHeader(
      'PEDP - Scenario E: Endurance (Soak) Test',
      '30-minute controlled load (1800s default) to detect memory leaks, connection pool drift, GC pauses, and gradual latency degradation.'
    ),
    buildHttpDefaults(),
    buildHeaderManager('endurance', 'endurance'),
    buildAllCsvDataSets(),
    buildThreadGroup({
      name: 'Endurance Sustained Workload Thread Group',
      usersExpr: '${__P(USERS,30)}',
      rampUpExpr: '${__P(RAMP_UP,60)}',
      durationExpr: '${__P(DURATION,1800)}',
      children: [
        buildConstantTimer(1000),
        ...buildWeightedBillingMix({
          claimRead: 40,
          claimWrite: 15,
          paymentRead: 20,
          paymentWrite: 10,
          financialReport: 15,
        }),
      ],
    }),
    buildThreadGroup({
      name: 'Endurance Health & Metrics Poller',
      usersExpr: '${__P(POLLER_USERS,1)}',
      rampUpExpr: '1',
      durationExpr: '${__P(DURATION,1800)}',
      children: [
        buildConstantTimer(10000, 'POLLER_INTERVAL_MS'),
        txHealthCheck(),
        txMetricsSnapshot(),
      ],
    }),
    buildListeners('endurance', 'endurance'),
    buildTestPlanFooter(),
  ].join('\n');
}

function generateBillingWorkflowTest() {
  return [
    buildTestPlanHeader(
      'PEDP - Scenario F: Mixed Billing Workload',
      'Configurable realistic mixed billing workflow covering claim retrieval, claim creation/update, payment retrieval/creation, and financial reporting.'
    ),
    buildHttpDefaults(),
    buildHeaderManager('billing-workflow', 'load'),
    buildAllCsvDataSets(),
    buildThreadGroup({
      name: 'Mixed Billing Workflow Thread Group',
      usersExpr: '${__P(USERS,40)}',
      rampUpExpr: '${__P(RAMP_UP,20)}',
      durationExpr: '${__P(DURATION,300)}',
      children: [
        buildConstantTimer(500),
        ...buildWeightedBillingMix({
          claimRead: 35,
          claimWrite: 20,
          paymentRead: 15,
          paymentWrite: 15,
          financialReport: 15,
        }),
      ],
    }),
    buildListeners('billing-workflow', 'load'),
    buildTestPlanFooter(),
  ].join('\n');
}

function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const plans = [
    { file: 'smoke-test.jmx', xml: generateSmokeTest() },
    { file: 'load-test.jmx', xml: generateLoadTest() },
    { file: 'stress-test.jmx', xml: generateStressTest() },
    { file: 'spike-test.jmx', xml: generateSpikeTest() },
    { file: 'endurance-test.jmx', xml: generateEnduranceTest() },
    { file: 'billing-workflow-test.jmx', xml: generateBillingWorkflowTest() },
  ];

  for (const plan of plans) {
    const outPath = path.join(OUT_DIR, plan.file);
    fs.writeFileSync(outPath, plan.xml, 'utf8');
    console.log(`[jmx-gen] Wrote ${outPath} (${plan.xml.length} bytes)`);
  }
}

if (require.main === module) {
  main();
}
