/**
 * PEDP P6 — Endurance Memory Growth Detector
 * Uses OLS linear trend and early-vs-late window delta to detect sustained
 * heap or RSS growth across test execution.
 */

const { ALGORITHM_VERSION, FINDING_SEVERITIES } = require('../intelligencePolicy');
const { computeLinearTrend, toFinite, round } = require('../statisticalAnalysisService');

function detectMemoryGrowth({ telemetry, thresholds, observationWindow, registerEvidence }) {
  const findings = [];
  const metrics = Array.isArray(telemetry?.metrics) ? telemetry.metrics : [];
  if (metrics.length === 0) return findings;

  const provider = telemetry.providerType || 'datadog';
  const corrLevel = telemetry.correlation?.level || 'approximate_time_window';

  const candidates = [
    { metricName: 'runtime.memory.heap_used', domain: 'runtime', label: 'Node.js Heap Used', unit: 'MB' },
    { metricName: 'runtime.memory.rss', domain: 'runtime', label: 'Process RSS Memory', unit: 'MB' },
    { metricName: 'infra.memory.utilization', domain: 'infrastructure', label: 'Memory Utilization', unit: '%' },
  ];

  for (const cand of candidates) {
    const series = metrics
      .filter((m) => m.metricName === cand.metricName && toFinite(m.value) !== null)
      .sort((a, b) => new Date(a.timestampUtc).getTime() - new Date(b.timestampUtc).getTime());
    if (series.length < 5) continue;

    const t0 = new Date(series[0].timestampUtc).getTime();
    const trend = computeLinearTrend(
      series.map((p, idx) => ({
        x: Number.isFinite(t0) ? (new Date(p.timestampUtc).getTime() - t0) / 1000 : idx,
        y: Number(p.value),
      }))
    );

    if (!trend.evaluated || trend.growthPct === null) continue;
    if (trend.slopePerUnitX <= 0 || trend.growthPct < thresholds.memoryGrowthWarningPct) continue;

    const severity =
      trend.growthPct >= thresholds.memoryGrowthCriticalPct && trend.rSquared >= 0.5
        ? FINDING_SEVERITIES.CRITICAL
        : trend.growthPct >= thresholds.memoryGrowthWarningPct
          ? FINDING_SEVERITIES.WARNING
          : null;
    if (!severity) continue;

    const evidenceUid = registerEvidence({
      domain: cand.domain,
      evidenceType: 'memory_growth_trend',
      classification: 'observed_fact',
      metricName: cand.metricName,
      observedValue: trend.lateAvg,
      baselineValue: trend.earlyAvg,
      unit: cand.unit,
      observationWindow,
      sourceProvider: provider,
      correlationLevel: corrLevel,
      summaryText: `${cand.label} grew +${trend.growthPct}% from early avg ${trend.earlyAvg} ${cand.unit} to late avg ${trend.lateAvg} ${cand.unit} (R²=${trend.rSquared}, n=${trend.sampleCount}).`,
      details: trend,
    });

    findings.push({
      findingUid: `reg-memory-growth-${cand.metricName.replace(/[^a-z0-9]+/gi, '-')}`,
      findingType: 'regression',
      detectorName: 'memoryGrowthDetector',
      algorithmVersion: ALGORITHM_VERSION,
      category: 'Endurance — Memory Growth',
      severity,
      title: `Sustained ${cand.label} growth (+${trend.growthPct}%) during execution`,
      description: `${cand.label} increased steadily from ${trend.earlyAvg} ${cand.unit} to ${trend.lateAvg} ${cand.unit} (+${trend.growthPct}%, linear fit R²=${trend.rSquared}).`,
      metricName: cand.metricName,
      endpointName: null,
      baselineValue: trend.earlyAvg,
      observedValue: trend.lateAvg,
      absoluteDelta: round(trend.lateAvg - trend.earlyAvg, 2),
      percentageDelta: trend.growthPct,
      thresholdValue: thresholds.memoryGrowthWarningPct,
      unit: cand.unit,
      observationWindow,
      evidenceRefs: [evidenceUid],
      dataCoverage: 'available',
      confidenceLevel: trend.rSquared >= 0.7 ? 'high' : 'medium',
      details: trend,
    });
    // Report primary runtime heap growth if present; avoid duplicate noise across correlated metrics unless both are strong
    if (cand.metricName === 'runtime.memory.heap_used') break;
  }

  return findings;
}

module.exports = { detectMemoryGrowth };
