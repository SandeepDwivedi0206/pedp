/**
 * PEDP P6 — Strict AI Response JSON Schema Validator
 *
 * Strips optional markdown fences if present, parses JSON strictly,
 * and validates every field type, cardinality, and allowed enum value.
 */

const { AiResponseValidationError } = require('../intelligenceErrors');

const ALLOWED_CONFIDENCE = new Set(['low', 'medium', 'high']);

function extractJsonString(rawText) {
  let text = String(rawText || '').trim();
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) text = fenced[1].trim();
  return text;
}

function validateAiResponseSchema(rawText) {
  const jsonStr = extractJsonString(rawText);
  let parsed;
  try {
    parsed = JSON.parse(jsonStr);
  } catch (err) {
    throw new AiResponseValidationError(`AI output is not valid JSON: ${err.message}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AiResponseValidationError('AI output root must be a JSON object');
  }

  const issues = [];
  if (typeof parsed.executiveInterpretation !== 'string' || !parsed.executiveInterpretation.trim()) {
    issues.push('executiveInterpretation must be a non-empty string');
  } else if (parsed.executiveInterpretation.length > 1500) {
    issues.push('executiveInterpretation exceeds maximum length (1500 chars)');
  }

  if (!Array.isArray(parsed.hypotheses)) {
    issues.push('hypotheses must be an array');
  } else {
    if (parsed.hypotheses.length > 8) {
      issues.push('hypotheses array exceeds maximum count (8)');
    }
    parsed.hypotheses.forEach((h, idx) => {
      if (!h || typeof h !== 'object' || Array.isArray(h)) {
        issues.push(`hypotheses[${idx}] must be an object`);
        return;
      }
      if (typeof h.title !== 'string' || !h.title.trim()) issues.push(`hypotheses[${idx}].title is required`);
      if (typeof h.description !== 'string' || !h.description.trim()) issues.push(`hypotheses[${idx}].description is required`);
      if (typeof h.suspectedComponent !== 'string' || !h.suspectedComponent.trim()) {
        issues.push(`hypotheses[${idx}].suspectedComponent is required`);
      }
      if (!Array.isArray(h.supportingEvidence)) issues.push(`hypotheses[${idx}].supportingEvidence must be an array`);
      if (h.contradictingEvidence !== undefined && !Array.isArray(h.contradictingEvidence)) {
        issues.push(`hypotheses[${idx}].contradictingEvidence must be an array`);
      }
      const conf = String(h.confidenceLevel || '').toLowerCase();
      if (!ALLOWED_CONFIDENCE.has(conf)) {
        issues.push(`hypotheses[${idx}].confidenceLevel must be low, medium, or high`);
      }
      if (!Array.isArray(h.alternativeExplanations)) {
        issues.push(`hypotheses[${idx}].alternativeExplanations must be an array`);
      }
      if (!Array.isArray(h.recommendedInvestigation)) {
        issues.push(`hypotheses[${idx}].recommendedInvestigation must be an array`);
      }
      if (h.dataLimitations !== undefined && !Array.isArray(h.dataLimitations)) {
        issues.push(`hypotheses[${idx}].dataLimitations must be an array`);
      }
    });
  }

  if (parsed.recommendationRefinements !== undefined && !Array.isArray(parsed.recommendationRefinements)) {
    issues.push('recommendationRefinements must be an array when provided');
  }

  if (issues.length > 0) {
    throw new AiResponseValidationError(`AI schema validation failed: ${issues.join('; ')}`, { issues });
  }

  // Strictly allowlist top-level fields so adversarial providers can NEVER inject
  // control keys like verdict, ciGate, overallScore, or execution directives.
  return {
    executiveInterpretation: parsed.executiveInterpretation,
    hypotheses: parsed.hypotheses,
    recommendationRefinements: Array.isArray(parsed.recommendationRefinements)
      ? parsed.recommendationRefinements
      : [],
  };
}

module.exports = {
  extractJsonString,
  validateAiResponseSchema,
};
