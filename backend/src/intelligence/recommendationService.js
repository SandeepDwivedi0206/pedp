/**
 * PEDP P6 — Evidence-Backed Deterministic Recommendation Engine
 *
 * Strict engineering rules:
 *   - Every recommendation MUST cite concrete deterministic evidence UIDs.
 *   - NEVER prescribes arbitrary CPU, memory, connection-pool, or thread counts
 *     without supporting capacity evidence.
 *   - Provides an explicit suggested validation experiment for every action.
 */

function buildDeterministicRecommendations({
  findings = [],
  baselineComparison = null,
  traceSummary = null,
  telemetry = null,
} = {}) {
  const recs = [];
  const has = (predicate) => findings.find(predicate);

  const dbPool = has((f) => f.findingUid === 'reg-db-pool-saturation');
  const dbQuery = has((f) => f.findingUid === 'reg-db-query-latency');
  const dbLock = has((f) => f.findingUid === 'reg-db-lock-contention');
  const cpu = has((f) => f.findingUid === 'reg-infra-cpu-saturation');
  const eventLoop = has((f) => f.findingUid === 'reg-runtime-event-loop-lag');
  const gc = has((f) => f.findingUid === 'reg-runtime-gc-duration');
  const memGrowth = has((f) => f.detectorName === 'memoryGrowthDetector');
  const endpointRegs = findings.filter((f) => f.detectorName === 'endpointRegressionDetector');
  const latencyReg = has((f) => f.findingUid === 'reg-latency-p95' || f.findingUid === 'reg-latency-p99');
  const errReg = has((f) => f.findingUid === 'reg-error-rate' || f.findingUid === 'reg-error-rate-absolute' || f.findingUid === 'anom-error-burst');

  if (dbPool) {
    recs.push({
      recommendationUid: 'REC-DB-POOL-01',
      source: 'deterministic',
      title: 'Investigate target database connection pool sizing and transaction hold times',
      description:
        'Audit connection acquisition wait queues, idle-in-transaction durations, and pool utilization before adjusting pool limits.',
      reason: `Target database connection pool reached ${dbPool.observedValue}% utilization during load execution.`,
      supportingEvidence: dbPool.evidenceRefs || [],
      expectedImpactArea: 'Database Connection Queueing & P95/P99 Latency',
      priority: dbPool.severity === 'critical' ? 'critical' : 'high',
      confidence: dbPool.confidenceLevel || 'high',
      validationExperiment:
        'Re-run the same workload profile while tracking db.pool.utilization and db.pool.wait_time after reducing long-held transactions or tuning pool sizing in staging.',
    });
  }

  if (dbQuery || dbLock) {
    const target = dbQuery || dbLock;
    recs.push({
      recommendationUid: 'REC-DB-QUERY-01',
      source: 'deterministic',
      title: 'Review slow database query execution plans and lock contention',
      description:
        'Capture EXPLAIN (ANALYZE, BUFFERS) for the top latency queries, verify composite index usage, and inspect lock wait chains.',
      reason: target.description,
      supportingEvidence: [...new Set([...(dbQuery?.evidenceRefs || []), ...(dbLock?.evidenceRefs || [])])],
      expectedImpactArea: 'Database Query Latency & Throughput',
      priority: target.severity === 'critical' ? 'critical' : 'high',
      confidence: target.confidenceLevel || 'high',
      validationExperiment:
        'Apply verified index or query plan improvements in staging and re-run the identical workload to confirm P95 and db.query.latency return to baseline.',
    });
  }

  if (eventLoop || gc) {
    const target = eventLoop || gc;
    recs.push({
      recommendationUid: 'REC-RUNTIME-01',
      source: 'deterministic',
      title: 'Investigate Node.js event-loop lag and V8 garbage collection pauses',
      description:
        'Profile synchronous execution paths, large payload serialization, and heap allocation rates on the Node.js service.',
      reason: target.description,
      supportingEvidence: [...new Set([...(eventLoop?.evidenceRefs || []), ...(gc?.evidenceRefs || [])])],
      expectedImpactArea: 'Node.js Tail Latency (P95/P99) & Responsiveness',
      priority: target.severity === 'critical' ? 'critical' : 'high',
      confidence: target.confidenceLevel || 'medium',
      validationExperiment:
        'Run a controlled steady-state load test with Node.js CPU/heap profiling enabled and verify runtime.event_loop.lag drops below 100 ms.',
    });
  }

  if (memGrowth) {
    recs.push({
      recommendationUid: 'REC-MEM-ENDURANCE-01',
      source: 'deterministic',
      title: 'Review memory growth trend during sustained execution for retention leaks',
      description:
        'Compare V8 heap snapshots taken early and late in an endurance run to identify unbounded caches, event listeners, or retained closures.',
      reason: memGrowth.description,
      supportingEvidence: memGrowth.evidenceRefs || [],
      expectedImpactArea: 'Long-Duration Stability & OOM Resilience',
      priority: memGrowth.severity === 'critical' ? 'critical' : 'high',
      confidence: memGrowth.confidenceLevel || 'medium',
      validationExperiment:
        'Execute a 30-minute endurance workload and verify heap_used stabilizes after warm-up (growth < 10%).',
    });
  }

  if (cpu) {
    recs.push({
      recommendationUid: 'REC-INFRA-CPU-01',
      source: 'deterministic',
      title: 'Investigate application compute CPU saturation and container throttling',
      description:
        'Review CPU flamegraphs and container throttling metrics to distinguish inefficient application code from compute capacity limits before resizing.',
      reason: cpu.description,
      supportingEvidence: cpu.evidenceRefs || [],
      expectedImpactArea: 'Compute Headroom & Request Throughput',
      priority: cpu.severity === 'critical' ? 'critical' : 'high',
      confidence: cpu.confidenceLevel || 'medium',
      validationExperiment:
        'Profile hot CPU functions under equivalent concurrency and re-benchmark throughput and P95 latency.',
    });
  }

  if (endpointRegs.length > 0) {
    const topEp = endpointRegs[0];
    recs.push({
      recommendationUid: 'REC-ENDPOINT-TRACES-01',
      source: 'deterministic',
      title: `Review distributed traces for regressed endpoint ${topEp.endpointName}`,
      description:
        `Inspect slow spans and downstream calls for ${topEp.endpointName} to isolate application handler vs database vs downstream service latency.`,
      reason: topEp.description,
      supportingEvidence: topEp.evidenceRefs || [],
      expectedImpactArea: `Endpoint Latency (${topEp.endpointName})`,
      priority: topEp.severity === 'critical' ? 'critical' : 'high',
      confidence: topEp.confidenceLevel || 'high',
      validationExperiment:
        `Run a targeted load test focused on ${topEp.endpointName} with APM tracing enabled and compare span breakdowns against baseline.`,
    });
  }

  if (errReg) {
    recs.push({
      recommendationUid: 'REC-ERRORS-01',
      source: 'deterministic',
      title: 'Audit error status distribution and failure traces under peak load',
      description:
        'Inspect HTTP 5xx/4xx response codes, timeout boundaries, and error spans in distributed traces to identify the primary failure mode.',
      reason: errReg.description,
      supportingEvidence: errReg.evidenceRefs || [],
      expectedImpactArea: 'Reliability & Error Rate',
      priority: errReg.severity === 'critical' ? 'critical' : 'high',
      confidence: errReg.confidenceLevel || 'high',
      validationExperiment:
        'Re-execute the load profile after addressing the failing dependency or timeout configuration and confirm error rate returns within SLA.',
    });
  }

  if (baselineComparison?.compatibility?.partialWarnings?.length > 0 || baselineComparison?.compatibility?.overrideApplied) {
    recs.push({
      recommendationUid: 'REC-WORKLOAD-PARITY-01',
      source: 'deterministic',
      title: 'Review workload, journey, and dataset parity before making infrastructure changes',
      description:
        'Verify that observed performance deltas are not caused by changed workload parameters, journey versions, or dataset skew.',
      reason:
        baselineComparison.compatibility.overrideWarning ||
        `Partial baseline compatibility warnings: ${baselineComparison.compatibility.partialWarnings.join('; ')}.`,
      supportingEvidence: latencyReg?.evidenceRefs || [],
      expectedImpactArea: 'Measurement Validity & Regression Attribution',
      priority: 'medium',
      confidence: 'high',
      validationExperiment:
        'Re-run the candidate build using the exact baseline workload version, journey version, and dataset checksum.',
    });
  }

  if (!telemetry?.summary || Object.keys(telemetry.summary.metricSummaries || {}).length === 0) {
    recs.push({
      recommendationUid: 'REC-TELEMETRY-COVERAGE-01',
      source: 'deterministic',
      title: 'Enable P5 observability mapping for deeper root-cause correlation',
      description:
        'Configure a Datadog provider and application/environment mapping so future runs correlate JMeter results with APM, infrastructure, database, and runtime metrics.',
      reason: 'No correlated observability telemetry snapshot was available for this run.',
      supportingEvidence: [],
      expectedImpactArea: 'Diagnostic Coverage & Root-Cause Confidence',
      priority: 'low',
      confidence: 'high',
      validationExperiment:
        'Register a Datadog mapping in Observability & APM and run a smoke/load workload to verify correlated snapshots.',
    });
  }

  if (recs.length === 0 && !latencyReg && !errReg) {
    recs.push({
      recommendationUid: 'REC-BASELINE-PROMOTE-01',
      source: 'deterministic',
      title: 'Consider promoting this healthy execution as a versioned baseline',
      description:
        'No regressions or critical anomalies were detected. Promoting this run to perf_baselines provides a verified reference for future builds.',
      reason: 'All evaluated latency, throughput, error, and SLA checks passed without regression.',
      supportingEvidence: [],
      expectedImpactArea: 'Continuous Regression Governance',
      priority: 'low',
      confidence: 'high',
      validationExperiment:
        'Promote the run via /api/platform/baselines and wire analysis/ci-gate.js in CI/CD.',
    });
  }

  const priorityRank = { critical: 0, high: 1, medium: 2, low: 3 };
  recs.sort((a, b) => (priorityRank[a.priority] ?? 9) - (priorityRank[b.priority] ?? 9));
  return recs;
}

module.exports = { buildDeterministicRecommendations };
