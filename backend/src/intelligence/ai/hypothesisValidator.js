/**
 * PEDP P6 — Evidence Grounding & Hypothesis Validator
 *
 * Strictly cross-checks every AI-generated hypothesis against the immutable
 * deterministic evidence catalog. Rejects hallucinated evidence references,
 * strips unsupported claims, and enforces AI advisory confidence semantics.
 */

const { sanitizeUntrustedText } = require('../intelligencePolicy');

function validateAndGroundHypotheses(parsedAiResponse, evidenceCatalog = [], existingRecommendations = []) {
  const validEvidenceIds = new Set((evidenceCatalog || []).map((e) => e.evidenceUid));
  const validRecUids = new Set((existingRecommendations || []).map((r) => r.recommendationUid));

  const acceptedHypotheses = [];
  const rejectedHypotheses = [];
  const validationIssues = [];

  (parsedAiResponse.hypotheses || []).forEach((h, idx) => {
    const supporting = Array.isArray(h.supportingEvidence) ? h.supportingEvidence.map(String) : [];
    const contradicting = Array.isArray(h.contradictingEvidence) ? h.contradictingEvidence.map(String) : [];

    const unknownSupporting = supporting.filter((id) => !validEvidenceIds.has(id));
    const unknownContradicting = contradicting.filter((id) => !validEvidenceIds.has(id));

    // Also detect hallucinated EVID-* citations embedded inline in description text
    const inlineIds = [...new Set((String(h.description || '').match(/\bEVID-\d+\b/g) || []))];
    const unknownInline = inlineIds.filter((id) => !validEvidenceIds.has(id));

    if (unknownSupporting.length > 0 || unknownContradicting.length > 0 || unknownInline.length > 0) {
      const reason = `Unsupported evidence reference(s): ${[...unknownSupporting, ...unknownContradicting, ...unknownInline].join(', ')}`;
      validationIssues.push(`Hypothesis ${idx + 1} rejected: ${reason}`);
      rejectedHypotheses.push({
        title: sanitizeUntrustedText(h.title, 200),
        reason,
      });
      return;
    }

    // If evidence exists in the run, require at least one supporting evidence ID (prevent unsupported speculation)
    if (validEvidenceIds.size > 0 && supporting.length === 0) {
      const reason = 'Hypothesis cited zero supporting evidence IDs despite available measured evidence';
      validationIssues.push(`Hypothesis ${idx + 1} rejected: ${reason}`);
      rejectedHypotheses.push({
        title: sanitizeUntrustedText(h.title, 200),
        reason,
      });
      return;
    }

    acceptedHypotheses.push({
      hypothesisUid: `HYP-AI-${String(acceptedHypotheses.length + 1).padStart(2, '0')}`,
      source: 'ai_assisted',
      rankOrder: acceptedHypotheses.length + 1,
      title: sanitizeUntrustedText(h.title, 240),
      description: sanitizeUntrustedText(h.description, 1000),
      suspectedComponent: sanitizeUntrustedText(h.suspectedComponent, 120),
      supportingEvidence: [...new Set(supporting)],
      contradictingEvidence: [...new Set(contradicting)],
      confidenceLevel: String(h.confidenceLevel || 'low').toLowerCase(),
      confidenceType: 'ai_advisory', // Explicitly distinct from statistical_evidence!
      alternativeExplanations: (h.alternativeExplanations || []).slice(0, 5).map((s) => sanitizeUntrustedText(s, 300)),
      recommendedInvestigation: (h.recommendedInvestigation || []).slice(0, 5).map((s) => sanitizeUntrustedText(s, 300)),
      dataLimitations: (h.dataLimitations || []).slice(0, 5).map((s) => sanitizeUntrustedText(s, 300)),
      validationStatus: 'verified',
    });
  });

  // Only allow wording refinements for existing deterministic recommendations (never invent new unsupported recs)
  const acceptedRefinements = new Map();
  for (const ref of parsedAiResponse.recommendationRefinements || []) {
    if (!ref || typeof ref !== 'object') continue;
    if (validRecUids.has(ref.recommendationUid) && typeof ref.refinedDescription === 'string' && ref.refinedDescription.trim()) {
      acceptedRefinements.set(ref.recommendationUid, sanitizeUntrustedText(ref.refinedDescription, 600));
    }
  }

  let safeInterpretation = sanitizeUntrustedText(parsedAiResponse.executiveInterpretation, 1000);
  const inlineExecIds = [...new Set((safeInterpretation.match(/\bEVID-\d+\b/g) || []))];
  const unknownExecIds = inlineExecIds.filter((id) => !validEvidenceIds.has(id));
  if (unknownExecIds.length > 0) {
    validationIssues.push(
      `Executive interpretation cited unsupported evidence ID(s): ${unknownExecIds.join(', ')}`
    );
    for (const badId of unknownExecIds) {
      safeInterpretation = safeInterpretation.replace(new RegExp(`\\b${badId}\\b`, 'g'), '[UNVERIFIED_REF_REMOVED]');
    }
  }

  return {
    ok: acceptedHypotheses.length > 0 || (parsedAiResponse.hypotheses || []).length === 0,
    executiveInterpretation: safeInterpretation,
    acceptedHypotheses,
    rejectedHypotheses,
    acceptedRefinements,
    validationIssues,
  };
}

module.exports = { validateAndGroundHypotheses };
