/**
 * PEDP JMeter Journey Compiler (P4.2)
 *
 * Translates engine-independent JourneyDefinitions (http_request, think_time, assertion)
 * into native Apache JMeter 5.6.3 XML elements:
 *   - HTTPSamplerProxy (relative paths, query params, bodies, timeouts, redirects DISABLED)
 *   - HeaderManager (non-secret step headers + ${__P(PEDP_CUSTOM_HEADER_N)} credential refs)
 *   - ResponseAssertion (expected HTTP status codes & required correlation failure guards)
 *   - JSONPathAssertion (JSON response assertions)
 *   - JSONPostProcessor (JSONPath correlation extraction)
 *   - RegexExtractor (HTTP response header correlation extraction)
 *   - TestAction + ConstantTimer (think_time pauses)
 *
 * Zero plaintext credentials, zero Groovy/JavaScript/BeanShell, 100% XML-escaped.
 */

const {
  escapeXml,
  translateTemplateToJMeter,
} = require('./jmeterCompilationValidator');

function buildQueryString(queryParams = {}, stepKey) {
  const entries = Object.entries(queryParams || {});
  if (entries.length === 0) return '';
  const parts = entries.map(([k, v]) => {
    const encodedKey = encodeURIComponent(k);
    // Preserve ${varName} placeholders unencoded so JMeter substitutes them at runtime
    const jmeterVal = translateTemplateToJMeter(String(v ?? ''), `${stepKey}.queryParams.${k}`);
    const safeVal = jmeterVal
      .split(/(\$\{[a-zA-Z_][a-zA-Z0-9_]*\})/)
      .map((seg) => (/^\$\{[a-zA-Z_][a-zA-Z0-9_]*\}$/.test(seg) ? seg : encodeURIComponent(seg)))
      .join('');
    return `${encodedKey}=${safeVal}`;
  });
  return `?${parts.join('&')}`;
}

function buildStatusAssertionXml(codes, label) {
  const pattern = codes.length === 1 ? `^${codes[0]}$` : `^(${codes.join('|')})$`;
  return `
          <ResponseAssertion guiclass="AssertionGui" testclass="ResponseAssertion" testname="${escapeXml(label)}" enabled="true">
            <collectionProp name="Asserion.test_strings">
              <stringProp name="status_code">${escapeXml(pattern)}</stringProp>
            </collectionProp>
            <stringProp name="Assertion.custom_message">Unexpected HTTP status code (expected ${escapeXml(codes.join(', '))})</stringProp>
            <stringProp name="Assertion.test_field">Assertion.response_code</stringProp>
            <boolProp name="Assertion.assume_success">false</boolProp>
            <intProp name="Assertion.test_type">1</intProp>
          </ResponseAssertion>
          <hashTree/>`;
}

function buildJsonAssertionXml(asrt, idx) {
  const expectedVal = asrt.existsOnly ? '' : translateTemplateToJMeter(asrt.expectedValue ?? '', `assertions[${idx}].expectedValue`);
  return `
          <JSONPathAssertion guiclass="JSONPathAssertionGui" testclass="JSONPathAssertion" testname="${escapeXml(`JSON Assertion: ${asrt.path}`)}" enabled="true">
            <stringProp name="JSON_PATH">${escapeXml(asrt.path)}</stringProp>
            <stringProp name="EXPECTED_VALUE">${escapeXml(expectedVal)}</stringProp>
            <boolProp name="JSONVALIDATION">${asrt.existsOnly ? 'false' : 'true'}</boolProp>
            <boolProp name="EXPECT_NULL">false</boolProp>
            <boolProp name="INVERT">false</boolProp>
            <boolProp name="ISREGEX">false</boolProp>
          </JSONPathAssertion>
          <hashTree/>`;
}

function buildExtractorXml(ext) {
  const varName = escapeXml(ext.variableName);
  const defaultVal = escapeXml(ext.defaultValue || '__PEDP_EXTRACT_MISSING__');
  const blocks = [];

  if (ext.source === 'json_path') {
    blocks.push(`
          <JSONPostProcessor guiclass="JSONPostProcessorGui" testclass="JSONPostProcessor" testname="${escapeXml(`Extract JSON: ${ext.variableName}`)}" enabled="true">
            <stringProp name="JSONPostProcessor.referenceNames">${varName}</stringProp>
            <stringProp name="JSONPostProcessor.jsonPathExprs">${escapeXml(ext.expression)}</stringProp>
            <stringProp name="JSONPostProcessor.match_numbers">1</stringProp>
            <stringProp name="JSONPostProcessor.defaultValues">${defaultVal}</stringProp>
          </JSONPostProcessor>
          <hashTree/>`);
  } else if (ext.source === 'header') {
    // Case-insensitive HTTP response header capture
    const headerRegex = `(?im)^${ext.expression.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*([^\\r\\n]+)`;
    blocks.push(`
          <RegexExtractor guiclass="RegexExtractorGui" testclass="RegexExtractor" testname="${escapeXml(`Extract Header: ${ext.variableName}`)}" enabled="true">
            <stringProp name="RegexExtractor.useHeaders">true</stringProp>
            <stringProp name="RegexExtractor.refname">${varName}</stringProp>
            <stringProp name="RegexExtractor.regex">${escapeXml(headerRegex)}</stringProp>
            <stringProp name="RegexExtractor.template">$1$</stringProp>
            <stringProp name="RegexExtractor.default">${defaultVal}</stringProp>
            <stringProp name="RegexExtractor.match_number">1</stringProp>
          </RegexExtractor>
          <hashTree/>`);
  }

  // If required correlation fails, assert on the extracted JMeter variable so the iteration stops safely
  if (ext.required !== false) {
    blocks.push(`
          <ResponseAssertion guiclass="AssertionGui" testclass="ResponseAssertion" testname="${escapeXml(`Require Correlation: ${ext.variableName}`)}" enabled="true">
            <collectionProp name="Asserion.test_strings">
              <stringProp name="missing_sentinel">__PEDP_EXTRACT_MISSING__</stringProp>
            </collectionProp>
            <stringProp name="Assertion.custom_message">Required correlation variable '${varName}' was not extracted from response</stringProp>
            <stringProp name="Assertion.scope">variable</stringProp>
            <stringProp name="Scope.variable">${varName}</stringProp>
            <stringProp name="Assertion.test_field">Assertion.response_data</stringProp>
            <boolProp name="Assertion.assume_success">false</boolProp>
            <intProp name="Assertion.test_type">12</intProp>
          </ResponseAssertion>
          <hashTree/>`);
  }

  return blocks.join('\n');
}

function buildStepHeaderManagerXml(stepHeaders = {}, headerPropEntries = [], stepKey) {
  const headerElements = [];
  let idx = 0;

  // Environment-level encrypted credentials injected solely via JMeter property placeholders
  for (const entry of headerPropEntries) {
    headerElements.push(`
              <elementProp name="env_hdr_${idx}" elementType="Header">
                <stringProp name="Header.name">${escapeXml(entry.headerName)}</stringProp>
                <stringProp name="Header.value">\${__P(${escapeXml(entry.propName)},)}</stringProp>
              </elementProp>`);
    idx += 1;
  }

  // Non-sensitive step-specific headers (supports {{variable}} correlation/dataset references)
  for (const [hName, hVal] of Object.entries(stepHeaders || {})) {
    const translated = translateTemplateToJMeter(hVal, `${stepKey}.headers.${hName}`);
    headerElements.push(`
              <elementProp name="step_hdr_${idx}" elementType="Header">
                <stringProp name="Header.name">${escapeXml(hName)}</stringProp>
                <stringProp name="Header.value">${escapeXml(translated)}</stringProp>
              </elementProp>`);
    idx += 1;
  }

  if (headerElements.length === 0) return '';

  return `
          <HeaderManager guiclass="HeaderPanel" testclass="HeaderManager" testname="Step Headers" enabled="true">
            <collectionProp name="HeaderManager.headers">${headerElements.join('')}
            </collectionProp>
          </HeaderManager>
          <hashTree/>`;
}

function compileHttpStepXml(step, headerPropEntries = []) {
  const jmeterPathBase = translateTemplateToJMeter(step.requestPath, `${step.stepKey}.requestPath`);
  const queryString = buildQueryString(step.queryParams, step.stepKey);
  const fullPath = `${jmeterPathBase}${queryString}`;

  const hasBody = step.payloadTemplate !== null && step.payloadTemplate !== undefined && step.payloadTemplate !== '';
  const bodyRaw = hasBody
    ? translateTemplateToJMeter(
        typeof step.payloadTemplate === 'string'
          ? step.payloadTemplate
          : JSON.stringify(step.payloadTemplate),
        `${step.stepKey}.payloadTemplate`
      )
    : '';

  const stepHeaders = { ...(step.headers || {}) };
  if (hasBody && !Object.keys(stepHeaders).some((k) => k.toLowerCase() === 'content-type')) {
    stepHeaders['Content-Type'] = 'application/json';
  }

  const childBlocks = [];
  const headerMgr = buildStepHeaderManagerXml(stepHeaders, headerPropEntries, step.stepKey);
  if (headerMgr) childBlocks.push(headerMgr);

  // Expected status codes assertion
  const expectedCodes = Array.isArray(step.expectedStatusCodes) && step.expectedStatusCodes.length > 0
    ? step.expectedStatusCodes
    : [200];
  childBlocks.push(buildStatusAssertionXml(expectedCodes, `Status Assertion (${expectedCodes.join(',')})`));

  // Additional step assertions
  (step.assertions || []).forEach((asrt, idx) => {
    if (asrt.type === 'status_code' && Array.isArray(asrt.expectedCodes) && asrt.expectedCodes.length > 0) {
      childBlocks.push(buildStatusAssertionXml(asrt.expectedCodes, `Custom Status Assertion #${idx + 1}`));
    } else if (asrt.type === 'json_path') {
      childBlocks.push(buildJsonAssertionXml(asrt, idx));
    }
  });

  // Correlation extractors
  for (const ext of step.extractors || []) {
    childBlocks.push(buildExtractorXml(ext));
  }

  const bodyBlock = hasBody
    ? `
          <boolProp name="HTTPSampler.postBodyRaw">true</boolProp>
          <elementProp name="HTTPsampler.Arguments" elementType="Arguments">
            <collectionProp name="Arguments.arguments">
              <elementProp name="" elementType="HTTPArgument">
                <boolProp name="HTTPArgument.always_encode">false</boolProp>
                <stringProp name="Argument.value">${escapeXml(bodyRaw)}</stringProp>
                <stringProp name="Argument.metadata">=</stringProp>
              </elementProp>
            </collectionProp>
          </elementProp>`
    : `
          <elementProp name="HTTPsampler.Arguments" elementType="Arguments" guiclass="HTTPArgumentsPanel" testclass="Arguments" testname="User Defined Variables" enabled="true">
            <collectionProp name="Arguments.arguments"/>
          </elementProp>`;

  const timeoutMs = Number(step.timeoutMs || 15000);

  return `
        <HTTPSamplerProxy guiclass="HttpTestSampleGui" testclass="HTTPSamplerProxy" testname="${escapeXml(step.name)}" enabled="true">${bodyBlock}
          <stringProp name="HTTPSampler.domain">\${__P(TARGET_HOST,127.0.0.1)}</stringProp>
          <stringProp name="HTTPSampler.port">\${__P(TARGET_PORT,3001)}</stringProp>
          <stringProp name="HTTPSampler.protocol">\${__P(TARGET_PROTOCOL,http)}</stringProp>
          <stringProp name="HTTPSampler.contentEncoding">UTF-8</stringProp>
          <stringProp name="HTTPSampler.path">${escapeXml(fullPath)}</stringProp>
          <stringProp name="HTTPSampler.method">${escapeXml(step.httpMethod)}</stringProp>
          <boolProp name="HTTPSampler.follow_redirects">false</boolProp>
          <boolProp name="HTTPSampler.auto_redirects">false</boolProp>
          <boolProp name="HTTPSampler.use_keepalive">true</boolProp>
          <boolProp name="HTTPSampler.DO_MULTIPART_POST">false</boolProp>
          <stringProp name="HTTPSampler.connect_timeout">${timeoutMs}</stringProp>
          <stringProp name="HTTPSampler.response_timeout">${timeoutMs}</stringProp>
        </HTTPSamplerProxy>
        <hashTree>${childBlocks.join('\n')}
        </hashTree>`;
}

function compileThinkTimeStepXml(step) {
  const delayMs = Number(step.thinkTimeMs ?? 500);
  return `
        <TestAction guiclass="TestActionGui" testclass="TestAction" testname="${escapeXml(step.name)}" enabled="true">
          <intProp name="ActionProcessor.action">1</intProp>
          <intProp name="ActionProcessor.target">0</intProp>
          <stringProp name="ActionProcessor.duration">${delayMs}</stringProp>
        </TestAction>
        <hashTree/>`;
}

function compileStandaloneAssertionStepXml(step) {
  const blocks = [];
  (step.assertions || []).forEach((asrt, idx) => {
    if (asrt.type === 'status_code' && Array.isArray(asrt.expectedCodes) && asrt.expectedCodes.length > 0) {
      blocks.push(buildStatusAssertionXml(asrt.expectedCodes, `${step.name} - Status #${idx + 1}`));
    } else if (asrt.type === 'json_path') {
      blocks.push(buildJsonAssertionXml(asrt, idx));
    }
  });
  return blocks.join('\n');
}

function compileJourneysToJmx(journeys = [], { headerPropEntries = [] } = {}) {
  const journeyBlocks = [];

  for (const journey of journeys) {
    const stepBlocks = [];
    const sortedSteps = [...(journey.steps || [])].sort(
      (a, b) => Number(a.executionOrder) - Number(b.executionOrder)
    );

    for (const step of sortedSteps) {
      if (step.stepType === 'http_request') {
        stepBlocks.push(compileHttpStepXml(step, headerPropEntries));
      } else if (step.stepType === 'think_time') {
        stepBlocks.push(compileThinkTimeStepXml(step));
      } else if (step.stepType === 'assertion') {
        stepBlocks.push(compileStandaloneAssertionStepXml(step));
      }
    }

    const controllerName = escapeXml(
      `Journey: ${journey.name} (v${journey.versionNumber || 1})`
    );
    journeyBlocks.push(`
      <GenericController guiclass="LogicControllerGui" testclass="GenericController" testname="${controllerName}" enabled="true"/>
      <hashTree>${stepBlocks.join('\n')}
      </hashTree>`);
  }

  return journeyBlocks.join('\n');
}

module.exports = {
  compileJourneysToJmx,
};
