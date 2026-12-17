/**
 * PEDP JMeter Compilation Validator & Safe XML Utilities (P4.2)
 *
 * Ensures:
 *   - Strict XML escaping (zero raw user string concatenation into XML)
 *   - Safe {{variable}} -> ${variable} translation blocking ${__...} JMeter function injection
 *   - Pre-compilation contract/engine/journey/dataset verification
 *   - Post-compilation JMX structural & security validation (no Groovy/BeanShell/shell/secrets)
 */

const { ValidationError } = require('../../utils/errors');
const { assertValidExecutionContract } = require('../executionContract');
const { EXECUTION_ENGINES } = require('../workloadTypes');
const {
  SAFE_PARAM_NAME_REGEX,
  JMETER_FUNC_INJECTION_REGEX,
} = require('../journeyDefinition');

const FORBIDDEN_JMX_PATTERNS = [
  { label: 'JSR223 element', regex: /JSR223(Sampler|PreProcessor|PostProcessor|Assertion|Timer|Listener)/i },
  { label: 'BeanShell element', regex: /BeanShell(Sampler|PreProcessor|PostProcessor|Assertion|Timer|Listener)/i },
  { label: 'BSF element', regex: /BSF(Sampler|PreProcessor|PostProcessor|Assertion|Timer|Listener)/i },
  { label: 'OS Process Sampler', regex: /SystemSampler/i },
  { label: 'JMeter Groovy/JS/Jexl function', regex: /\$\{\s*__(groovy|javaScript|jexl|jexl3|BeanShell)\s*\(/i },
  { label: 'Inline Bearer token secret', regex: /Bearer\s+[A-Za-z0-9._~+/-]{12,}/i },
];

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Translates safe {{varName}} placeholders into JMeter ${varName} syntax.
 * Rejects any JMeter function syntax (${__...}) or invalid placeholder identifiers.
 */
function translateTemplateToJMeter(rawStr, fieldLabel = 'template') {
  if (rawStr === null || rawStr === undefined) return '';
  const str = String(rawStr);

  if (JMETER_FUNC_INJECTION_REGEX.test(str)) {
    throw new ValidationError(
      `Compilation rejected: ${fieldLabel} contains prohibited JMeter function syntax '\${__...}'`
    );
  }

  return str.replace(/\{\{([^}]*)\}\}/g, (_full, inner) => {
    const varName = String(inner || '').trim();
    if (!SAFE_PARAM_NAME_REGEX.test(varName)) {
      throw new ValidationError(
        `Compilation rejected: ${fieldLabel} contains invalid parameter reference '{{${inner}}}'`
      );
    }
    return `\${${varName}}`;
  });
}

/**
 * Validates all inputs before compiling an ExecutionContract into JMeter XML.
 */
function validateCompilationInputs({ executionContract, journeys = [], datasets = [] } = {}) {
  assertValidExecutionContract(executionContract);

  const errors = [];
  const warnings = [];

  if (executionContract.engine?.name !== EXECUTION_ENGINES.JMETER) {
    errors.push(
      `JMeter compiler only supports engine '${EXECUTION_ENGINES.JMETER}'; received '${executionContract.engine?.name}'`
    );
  }

  if (!Array.isArray(journeys) || journeys.length === 0) {
    errors.push('At least one validated journey with steps is required to compile a JMeter workload');
  } else {
    const availableDatasetCols = new Set();
    for (const ds of datasets) {
      for (const col of ds.columns || []) {
        availableDatasetCols.add(col);
      }
    }

    for (const j of journeys) {
      if (!Array.isArray(j.steps) || j.steps.length === 0) {
        errors.push(`Journey '${j.journeyKey || j.name}' has no executable steps`);
        continue;
      }
      const httpSteps = j.steps.filter((s) => s.stepType === 'http_request');
      if (httpSteps.length === 0) {
        errors.push(`Journey '${j.journeyKey || j.name}' must include at least one http_request step`);
      }

      // Check parameter references against dataset columns & prior step extractors
      const extractedSoFar = new Set();
      for (const st of j.steps) {
        const inspectables = [
          st.requestPath || '',
          ...Object.values(st.queryParams || {}),
          ...Object.values(st.headers || {}),
          typeof st.payloadTemplate === 'string'
            ? st.payloadTemplate
            : st.payloadTemplate
              ? JSON.stringify(st.payloadTemplate)
              : '',
        ];
        for (const text of inspectables) {
          const matches = text.matchAll(/\{\{([^}]*)\}\}/g);
          for (const m of matches) {
            const varName = String(m[1] || '').trim();
            if (!SAFE_PARAM_NAME_REGEX.test(varName)) {
              errors.push(`Step '${st.stepKey}' has invalid parameter placeholder '{{${m[1]}}}'`);
            } else if (!availableDatasetCols.has(varName) && !extractedSoFar.has(varName)) {
              warnings.push(
                `Parameter '{{${varName}}}' in step '${st.stepKey}' is not provided by an attached dataset column or prior extractor`
              );
            }
          }
        }
        for (const ex of st.extractors || []) {
          if (ex.variableName) extractedSoFar.add(ex.variableName);
        }
      }
    }
  }

  for (const ds of datasets) {
    if (!ds.resolvedPath) {
      errors.push(`Dataset '${ds.datasetKey || ds.name}' is missing verified storage path`);
    }
    if (!Array.isArray(ds.columns) || ds.columns.length === 0) {
      errors.push(`Dataset '${ds.datasetKey || ds.name}' has no validated columns`);
    }
  }

  if (errors.length > 0) {
    throw new ValidationError('JMeter workload compilation input validation failed', errors);
  }

  return { valid: true, warnings };
}

/**
 * Validates compiled JMX XML before writing to disk or launching Apache JMeter.
 */
function validateCompiledJmxXml(jmxXml) {
  const errors = [];
  if (typeof jmxXml !== 'string' || jmxXml.trim().length === 0) {
    throw new ValidationError('Compiled JMX XML is empty');
  }

  if (!jmxXml.includes('<jmeterTestPlan') || !jmxXml.includes('</jmeterTestPlan>')) {
    errors.push('Compiled JMX is missing <jmeterTestPlan> root element');
  }
  if (!jmxXml.includes('<TestPlan ') || !jmxXml.includes('<ThreadGroup ')) {
    errors.push('Compiled JMX must contain TestPlan and at least one ThreadGroup');
  }
  if (!jmxXml.includes('<HTTPSamplerProxy ')) {
    errors.push('Compiled JMX must contain at least one HTTPSamplerProxy');
  }

  // Ensure redirect blocking is preserved on every compiled HTTPSamplerProxy
  if (jmxXml.includes('name="HTTPSampler.follow_redirects">true<')) {
    errors.push('Compiled JMX must NEVER enable HTTPSampler.follow_redirects (P2.1 redirect SSRF policy)');
  }
  if (jmxXml.includes('name="HTTPSampler.auto_redirects">true<')) {
    errors.push('Compiled JMX must NEVER enable HTTPSampler.auto_redirects (P2.1 redirect SSRF policy)');
  }

  // Security scan against forbidden script/shell samplers or raw secrets
  for (const rule of FORBIDDEN_JMX_PATTERNS) {
    if (rule.regex.test(jmxXml)) {
      errors.push(`Compiled JMX failed security validation: detected prohibited ${rule.label}`);
    }
  }

  // Basic XML tag balance sanity check on major container tags
  const containerTags = ['jmeterTestPlan', 'hashTree', 'TestPlan', 'ThreadGroup', 'HTTPSamplerProxy'];
  for (const tag of containerTags) {
    const opens = (jmxXml.match(new RegExp(`<${tag}(?:\\s|>|\\/)`, 'g')) || []).length;
    const closes = (jmxXml.match(new RegExp(`</${tag}>`, 'g')) || []).length;
    const selfCloses = (jmxXml.match(new RegExp(`<${tag}\\b[^>]*/>`, 'g')) || []).length;
    if (opens - selfCloses !== closes) {
      errors.push(`Malformed XML: unbalanced <${tag}> tags (open=${opens - selfCloses}, close=${closes})`);
    }
  }

  if (errors.length > 0) {
    throw new ValidationError('Compiled JMX failed post-compilation validation', errors);
  }
  return true;
}

module.exports = {
  escapeXml,
  translateTemplateToJMeter,
  validateCompilationInputs,
  validateCompiledJmxXml,
};
