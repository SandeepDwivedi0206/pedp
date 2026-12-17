/**
 * PEDP P6 — Automated Regression Detection Service
 * Orchestrates all deterministic regression detectors using SLA-aware thresholds.
 */

const { detectLatencyRegressions } = require('./detectors/latencyRegressionDetector');
const { detectThroughputRegressions } = require('./detectors/throughputRegressionDetector');
const { detectErrorRateRegressions } = require('./detectors/errorRateAnomalyDetector');
const { detectResourceSaturation } = require('./detectors/resourceSaturationDetector');
const { detectDatabaseBottlenecks } = require('./detectors/databaseBottleneckDetector');
const { detectRuntimeBottlenecks } = require('./detectors/runtimeBottleneckDetector');
const { detectMemoryGrowth } = require('./detectors/memoryGrowthDetector');
const { detectEndpointRegressions } = require('./detectors/endpointRegressionDetector');

function runRegressionDetectors({
  run,
  baselineComparison,
  telemetry,
  thresholds,
  observationWindow,
  registerEvidence,
} = {}) {
  const ctx = {
    run,
    baselineComparison,
    telemetry,
    thresholds,
    observationWindow,
    registerEvidence,
  };

  const findings = [
    ...detectLatencyRegressions(ctx),
    ...detectThroughputRegressions(ctx),
    ...detectErrorRateRegressions(ctx),
    ...detectEndpointRegressions(ctx),
    ...detectResourceSaturation(ctx),
    ...detectDatabaseBottlenecks(ctx),
    ...detectRuntimeBottlenecks(ctx),
    ...detectMemoryGrowth(ctx),
  ];

  // Deterministic ordering: critical -> major -> warning -> informational
  const rank = { critical: 0, major: 1, warning: 2, informational: 3 };
  findings.sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9));

  return findings;
}

module.exports = { runRegressionDetectors };
