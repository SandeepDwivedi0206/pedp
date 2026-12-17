/**
 * PEDP P6 — Cross-Domain Bottleneck & Deterministic Hypothesis Synthesis Service
 *
 * Correlates JMeter load regressions + P5 APM + Infrastructure + Target Database +
 * Node.js Runtime + Distributed Traces into structured evidence chains.
 *
 * Epistemological discipline:
 *   - Strictly distinguishes:
 *       1. `observed_fact`        — single-domain measured observation without cross-domain impact linkage
 *       2. `correlation`          — temporal/window co-occurrence ONLY (NEVER proves causation)
 *       3. `possible_bottleneck`  — single corroborating domain signal under strong/exact mapping
 *       4. `probable_bottleneck`  — multiple corroborating signals across domains under strong/exact mapping
 *       5. `confirmed_bottleneck` — exact run-ID correlation + primary degradation + direct mechanism evidence
 *   - Temporal correlation alone (`approximate_time_window`, `weak`, `unavailable`) can NEVER produce
 *     `possible_bottleneck`, `probable_bottleneck`, or `confirmed_bottleneck`.
 *   - Produces reproducible deterministic hypotheses BEFORE optional AI interpretation.
 */

const { ALGORITHM_VERSION, FINDING_SEVERITIES } = require('./intelligencePolicy');
const { toFinite, round } = require('./statisticalAnalysisService');

const BOTTLENECK_CLASSIFICATIONS = Object.freeze({
  OBSERVED_FACT: 'observed_fact',
  CORRELATION: 'correlation',
  POSSIBLE_BOTTLENECK: 'possible_bottleneck',
  PROBABLE_BOTTLENECK: 'probable_bottleneck',
  CONFIRMED_BOTTLENECK: 'confirmed_bottleneck',
});

/**
 * Deterministic epistemological classifier mapping telemetry correlation strength,
 * cross-domain corroboration, and direct mechanism evidence to an exact classification tier.
 */
function classifyBottleneckEvidence({
  correlationLevel = 'unavailable',
  hasPrimaryImpact = false,
  corroboratingSignalCount = 0,
  hasDirectMechanismEvidence = false,
  dataAvailability = 'available',
} = {}) {
  const corr = String(correlationLevel || 'unavailable').toLowerCase();
  const isExact = corr === 'exact';
  const isStrong = corr === 'strong_mapping';
  const isTemporalOnly = corr === 'approximate_time_window' || corr === 'weak' || corr === 'temporal_only';

  if (dataAvailability !== 'available' && dataAvailability !== 'partial') {
    return {
      classification: BOTTLENECK_CLASSIFICATIONS.OBSERVED_FACT,
      evidenceQuality: 'low',
      correlationStrength: 'none',
      causationProven: false,
      confidenceLevel: 'low',
      epistemologicalReason: 'Supporting telemetry domain was unavailable; recorded as observed fact only.',
    };
  }

  // No primary load-test impact -> observed fact only (never a bottleneck)
  if (!hasPrimaryImpact) {
    return {
      classification: BOTTLENECK_CLASSIFICATIONS.OBSERVED_FACT,
      evidenceQuality: isExact ? 'high' : isStrong ? 'medium' : 'low',
      correlationStrength: isExact ? 'exact' : isStrong ? 'strong' : isTemporalOnly ? 'temporal_only' : 'none',
      causationProven: false,
      confidenceLevel: 'low',
      epistemologicalReason: 'Metric elevation observed without a corroborated primary load-test latency/throughput/error impact.',
    };
  }

  // Temporal / approximate time-window correlation can NEVER establish causation or bottleneck status
  if (!isExact && !isStrong) {
    return {
      classification: BOTTLENECK_CLASSIFICATIONS.CORRELATION,
      evidenceQuality: 'low',
      correlationStrength: isTemporalOnly ? 'temporal_only' : 'none',
      causationProven: false,
      confidenceLevel: 'low',
      epistemologicalReason:
        `Telemetry correlation is '${corr}' (temporal overlap only). Temporal correlation alone does not establish causation.`,
    };
  }

  // Confirmed bottleneck requires EXACT run-ID correlation + direct causal mechanism evidence + full availability
  if (isExact && hasDirectMechanismEvidence && corroboratingSignalCount >= 2 && dataAvailability === 'available') {
    return {
      classification: BOTTLENECK_CLASSIFICATIONS.CONFIRMED_BOTTLENECK,
      evidenceQuality: 'high',
      correlationStrength: 'exact',
      causationProven: true,
      confidenceLevel: 'high',
      epistemologicalReason:
        'Exact run-ID correlated telemetry with primary impact, multi-signal corroboration, and direct mechanism evidence (traces/wait queues/saturation).',
    };
  }

  // Probable bottleneck: multiple corroborating signals under exact or strong_mapping, or direct mechanism under strong_mapping
  if (corroboratingSignalCount >= 2 || hasDirectMechanismEvidence) {
    return {
      classification: BOTTLENECK_CLASSIFICATIONS.PROBABLE_BOTTLENECK,
      evidenceQuality: isExact ? 'high' : 'medium',
      correlationStrength: isExact ? 'exact' : 'strong',
      causationProven: false,
      confidenceLevel: isExact ? 'high' : 'medium',
      epistemologicalReason: isExact
        ? 'Exact run-ID correlation with multiple corroborating signals, pending direct causal trace/wait-queue confirmation.'
        : 'Strong service/environment mapping with multi-signal or direct mechanism corroboration; exact run-ID trace propagation needed for confirmed causation.',
    };
  }

  // Possible bottleneck: single corroborating domain signal under strong_mapping or exact correlation
  return {
    classification: BOTTLENECK_CLASSIFICATIONS.POSSIBLE_BOTTLENECK,
    evidenceQuality: isExact ? 'medium' : 'medium',
    correlationStrength: isExact ? 'exact' : 'strong',
    causationProven: false,
    confidenceLevel: 'medium',
    epistemologicalReason:
      'Single corroborating domain indicator aligned with primary degradation under strong/exact mapping; additional domain or trace evidence required.',
  };
}

function summarizeSlowTraces(traces = [], slowThresholdMs = 500) {
  const list = Array.isArray(traces) ? traces : [];
  if (list.length === 0) return null;

  const slowSpans = list
    .filter((t) => toFinite(t.durationMs) !== null && Number(t.durationMs) >= slowThresholdMs)
    .sort((a, b) => Number(b.durationMs) - Number(a.durationMs));
  const errorSpans = list.filter((t) => Boolean(t.isError));

  // Count repeated slow operations (critical path pattern)
  const opCounts = new Map();
  for (const s of slowSpans) {
    const key = `${s.serviceName || 'service'}:${s.operationName || 'op'}:${s.resourceName || ''}`;
    const entry = opCounts.get(key) || { serviceName: s.serviceName, operationName: s.operationName, resourceName: s.resourceName, count: 0, maxDurationMs: 0, traceIds: [] };
    entry.count += 1;
    entry.maxDurationMs = Math.max(entry.maxDurationMs, Number(s.durationMs));
    if (s.traceId && entry.traceIds.length < 5 && !entry.traceIds.includes(s.traceId)) {
      entry.traceIds.push(s.traceId);
    }
    opCounts.set(key, entry);
  }

  const repeatedSlowOps = Array.from(opCounts.values()).sort((a, b) => b.maxDurationMs - a.maxDurationMs);
  const dbSlowSpans = slowSpans.filter((s) =>
    /pg|postgres|sql|db|query/i.test(`${s.operationName || ''} ${s.serviceName || ''} ${s.resourceName || ''}`)
  );

  return {
    totalSpans: list.length,
    slowSpansCount: slowSpans.length,
    errorSpansCount: errorSpans.length,
    dbSlowSpansCount: dbSlowSpans.length,
    topSlowSpans: slowSpans.slice(0, 5),
    topErrorSpans: errorSpans.slice(0, 5),
    repeatedSlowOps: repeatedSlowOps.slice(0, 5),
  };
}

function analyzeCrossDomainBottlenecks({
  run,
  regressionFindings = [],
  anomalyFindings = [],
  telemetry = null,
  traces = [],
  observationWindow,
  registerEvidence,
} = {}) {
  const bottleneckFindings = [];
  const deterministicHypotheses = [];
  const evidenceChains = [];

  const allFindings = [...regressionFindings, ...anomalyFindings];
  const findByMetric = (prefix) => allFindings.filter((f) => String(f.metricName || '').startsWith(prefix));
  const findByUid = (uid) => allFindings.find((f) => f.findingUid === uid);

  const latencyReg =
    findByUid('reg-latency-p95') ||
    findByUid('reg-latency-p99') ||
    findByUid('reg-latency-avg') ||
    findByUid('anom-latency-changepoint');
  const throughputReg = findByUid('reg-throughput-rps');
  const errorReg = findByUid('reg-error-rate') || findByUid('reg-error-rate-absolute') || findByUid('anom-error-burst');
  const endpointRegs = allFindings.filter((f) => f.detectorName === 'endpointRegressionDetector');

  const dbPoolFinding = findByUid('reg-db-pool-saturation');
  const dbQueryFinding = findByUid('reg-db-query-latency');
  const dbLockFinding = findByUid('reg-db-lock-contention');
  const dbCpuFinding = findByUid('reg-db-cpu-saturation');
  const cpuFinding = findByUid('reg-infra-cpu-saturation');
  const memFinding = findByUid('reg-infra-memory-pressure');
  const memGrowthFinding = allFindings.find((f) => f.detectorName === 'memoryGrowthDetector');
  const eventLoopFinding = findByUid('reg-runtime-event-loop-lag');
  const gcFinding = findByUid('reg-runtime-gc-duration');

  const corrLevel = telemetry?.correlation?.level || 'unavailable';
  const strongCorr = corrLevel === 'exact' || corrLevel === 'strong_mapping';

  // Distributed Trace Evidence Synthesis
  const traceSummary = summarizeSlowTraces(traces, 300);
  let traceEvidenceUid = null;
  if (traceSummary && (traceSummary.slowSpansCount > 0 || traceSummary.errorSpansCount > 0)) {
    traceEvidenceUid = registerEvidence({
      domain: 'traces',
      evidenceType: 'distributed_trace_analysis',
      classification: 'observed_fact',
      metricName: 'trace.span.duration_ms',
      observedValue: traceSummary.topSlowSpans[0] ? round(traceSummary.topSlowSpans[0].durationMs, 2) : null,
      baselineValue: null,
      unit: 'ms',
      observationWindow,
      sourceProvider: telemetry?.providerType || 'datadog',
      correlationLevel: corrLevel,
      traceReferences: traceSummary.topSlowSpans.map((s) => ({
        traceId: s.traceId,
        spanId: s.spanId,
        service: s.serviceName,
        operation: s.operationName,
        durationMs: round(s.durationMs, 2),
        isError: Boolean(s.isError),
        providerUrl: s.providerUrl || null,
      })),
      summaryText: `Distributed trace analysis found ${traceSummary.slowSpansCount} slow span(s) (>=300ms) and ${traceSummary.errorSpansCount} error span(s) across ${traceSummary.totalSpans} spans.`,
      details: { repeatedSlowOps: traceSummary.repeatedSlowOps, dbSlowSpansCount: traceSummary.dbSlowSpansCount },
    });
  }

  // Chain 1: Database Connection Pool / Query Contention <-> Application Latency
  if (dbPoolFinding || dbQueryFinding || dbLockFinding || dbCpuFinding) {
    const supporting = [];
    const facts = [];
    if (latencyReg) {
      supporting.push(...(latencyReg.evidenceRefs || []));
      facts.push(`Observed fact: ${latencyReg.title}.`);
    }
    if (throughputReg) {
      supporting.push(...(throughputReg.evidenceRefs || []));
      facts.push(`Observed fact: ${throughputReg.title}.`);
    }
    for (const f of [dbPoolFinding, dbQueryFinding, dbLockFinding, dbCpuFinding].filter(Boolean)) {
      supporting.push(...(f.evidenceRefs || []));
      facts.push(`Observed fact: ${f.title}.`);
    }
    if (traceEvidenceUid && traceSummary?.dbSlowSpansCount > 0) {
      supporting.push(traceEvidenceUid);
      facts.push(`Observed fact: ${traceSummary.dbSlowSpansCount} slow database spans observed in distributed traces.`);
    }

    const uniqueRefs = [...new Set(supporting)];
    const corroboratedCount = [dbPoolFinding, dbQueryFinding, dbLockFinding, dbCpuFinding].filter(Boolean).length
      + ((traceSummary?.dbSlowSpansCount || 0) > 0 ? 1 : 0);
    const hasDirectDbMechanism = Boolean(
      (traceSummary?.dbSlowSpansCount || 0) > 0 ||
      dbLockFinding ||
      (dbPoolFinding && dbQueryFinding)
    );
    const assessment = classifyBottleneckEvidence({
      correlationLevel: corrLevel,
      hasPrimaryImpact: Boolean(latencyReg || throughputReg),
      corroboratingSignalCount: corroboratedCount,
      hasDirectMechanismEvidence: hasDirectDbMechanism,
      dataAvailability: 'available',
    });
    const { classification, evidenceQuality, correlationStrength, causationProven, confidenceLevel, epistemologicalReason } = assessment;

    const bnEvidenceUid = registerEvidence({
      domain: 'database',
      evidenceType: 'cross_domain_db_bottleneck',
      classification,
      metricName: (dbPoolFinding || dbQueryFinding || dbLockFinding || dbCpuFinding).metricName,
      observedValue: (dbPoolFinding || dbQueryFinding || dbLockFinding || dbCpuFinding).observedValue,
      baselineValue: (dbPoolFinding || dbQueryFinding || dbLockFinding || dbCpuFinding).baselineValue,
      unit: (dbPoolFinding || dbQueryFinding || dbLockFinding || dbCpuFinding).unit,
      observationWindow,
      sourceProvider: telemetry?.providerType || 'datadog',
      correlationLevel: corrLevel,
      summaryText: `${facts.join(' ')} Classification: ${classification} (${epistemologicalReason})`,
      details: {
        supportingEvidenceRefs: uniqueRefs,
        corroboratedDomains: ['jmeter', 'database', ...(traceSummary?.dbSlowSpansCount ? ['traces'] : [])],
        evidenceQuality,
        correlationStrength,
        causationProven,
        epistemologicalReason,
      },
    });

    const fullRefs = [...new Set([...uniqueRefs, bnEvidenceUid])];
    evidenceChains.push({
      chainId: 'chain-database-saturation',
      classification,
      evidenceQuality,
      correlationStrength,
      causationProven,
      epistemologicalReason,
      facts,
      evidenceRefs: fullRefs,
    });

    bottleneckFindings.push({
      findingUid: 'bn-cross-domain-database',
      findingType: 'bottleneck',
      detectorName: 'bottleneckAnalysisService',
      algorithmVersion: ALGORITHM_VERSION,
      category: 'Cross-Domain Bottleneck — Database',
      severity: classification === BOTTLENECK_CLASSIFICATIONS.CONFIRMED_BOTTLENECK
        ? FINDING_SEVERITIES.CRITICAL
        : classification === BOTTLENECK_CLASSIFICATIONS.PROBABLE_BOTTLENECK
          ? FINDING_SEVERITIES.MAJOR
          : FINDING_SEVERITIES.WARNING,
      title: dbPoolFinding && dbQueryFinding
        ? 'Database connection pool saturation and query latency elevation correlated with API slowdown'
        : dbPoolFinding
          ? 'Target database connection pool saturation contributing to latency'
          : 'Target database query latency / contention contributing to slowdown',
      description: `${facts.join(' ')} Assessment: ${classification.replace(/_/g, ' ')}. ${epistemologicalReason}`,
      metricName: (dbPoolFinding || dbQueryFinding || dbLockFinding || dbCpuFinding).metricName,
      endpointName: endpointRegs[0]?.endpointName || null,
      baselineValue: (dbPoolFinding || dbQueryFinding || dbLockFinding || dbCpuFinding).baselineValue,
      observedValue: (dbPoolFinding || dbQueryFinding || dbLockFinding || dbCpuFinding).observedValue,
      absoluteDelta: (dbPoolFinding || dbQueryFinding || dbLockFinding || dbCpuFinding).absoluteDelta,
      percentageDelta: (dbPoolFinding || dbQueryFinding || dbLockFinding || dbCpuFinding).percentageDelta,
      thresholdValue: (dbPoolFinding || dbQueryFinding || dbLockFinding || dbCpuFinding).thresholdValue,
      unit: (dbPoolFinding || dbQueryFinding || dbLockFinding || dbCpuFinding).unit,
      observationWindow,
      evidenceRefs: fullRefs,
      dataCoverage: 'available',
      confidenceLevel,
      details: {
        classification,
        correlationLevel: corrLevel,
        correlationStrength,
        evidenceQuality,
        causationProven,
        epistemologicalReason,
      },
    });

    deterministicHypotheses.push({
      hypothesisUid: 'HYP-DET-DB-01',
      source: 'deterministic',
      rankOrder: 1,
      title: 'Target PostgreSQL connection pool contention or slow query execution',
      description: `Correlated load-test latency and target database telemetry indicate database-layer queueing or query latency growth (${classification.replace(/_/g, ' ')}). ${epistemologicalReason}`,
      suspectedComponent: 'target_database',
      supportingEvidence: fullRefs,
      contradictingEvidence: [],
      confidenceLevel,
      confidenceType: 'statistical_evidence',
      alternativeExplanations: [
        'Downstream synchronous API calls holding database transactions open longer than expected.',
        'Missing composite index or stale PostgreSQL planner statistics (ANALYZE) on target tables.',
      ],
      recommendedInvestigation: [
        'Run EXPLAIN (ANALYZE, BUFFERS) on slowest endpoint queries against target PostgreSQL.',
        'Inspect pg_stat_activity for idle-in-transaction sessions and connection wait queues.',
      ],
      dataLimitations: causationProven
        ? []
        : [`Bottleneck classification is '${classification}' (correlation='${corrLevel}'); ${epistemologicalReason}`],
      validationStatus: 'verified',
    });
  }

  // Chain 2: Node.js Event Loop / Runtime Saturation <-> Tail Latency
  if (eventLoopFinding || gcFinding) {
    const supporting = [
      ...(latencyReg?.evidenceRefs || []),
      ...(eventLoopFinding?.evidenceRefs || []),
      ...(gcFinding?.evidenceRefs || []),
    ];
    const uniqueRefs = [...new Set(supporting)];
    const runtimeSignals = [eventLoopFinding, gcFinding].filter(Boolean).length;
    const hasDirectRuntimeMechanism = Boolean(eventLoopFinding && gcFinding);
    const assessment = classifyBottleneckEvidence({
      correlationLevel: corrLevel,
      hasPrimaryImpact: Boolean(latencyReg),
      corroboratingSignalCount: runtimeSignals,
      hasDirectMechanismEvidence: hasDirectRuntimeMechanism,
      dataAvailability: 'available',
    });
    const { classification, evidenceQuality, correlationStrength, causationProven, confidenceLevel, epistemologicalReason } = assessment;

    const bnUid = registerEvidence({
      domain: 'runtime',
      evidenceType: 'cross_domain_runtime_bottleneck',
      classification,
      metricName: (eventLoopFinding || gcFinding).metricName,
      observedValue: (eventLoopFinding || gcFinding).observedValue,
      baselineValue: (eventLoopFinding || gcFinding).baselineValue,
      unit: 'ms',
      observationWindow,
      sourceProvider: telemetry?.providerType || 'datadog',
      correlationLevel: corrLevel,
      summaryText: `Node.js runtime pressure (${(eventLoopFinding || gcFinding).title}) coincided with request latency elevation (${classification}). ${epistemologicalReason}`,
      details: { evidenceQuality, correlationStrength, causationProven, epistemologicalReason },
    });
    const fullRefs = [...new Set([...uniqueRefs, bnUid])];

    evidenceChains.push({
      chainId: 'chain-runtime-saturation',
      classification,
      evidenceQuality,
      correlationStrength,
      causationProven,
      epistemologicalReason,
      facts: [(eventLoopFinding || gcFinding).title, ...(latencyReg ? [latencyReg.title] : [])],
      evidenceRefs: fullRefs,
    });

    bottleneckFindings.push({
      findingUid: 'bn-cross-domain-runtime',
      findingType: 'bottleneck',
      detectorName: 'bottleneckAnalysisService',
      algorithmVersion: ALGORITHM_VERSION,
      category: 'Cross-Domain Bottleneck — Node.js Runtime',
      severity: classification === BOTTLENECK_CLASSIFICATIONS.CONFIRMED_BOTTLENECK || eventLoopFinding?.severity === 'critical'
        ? FINDING_SEVERITIES.CRITICAL
        : FINDING_SEVERITIES.MAJOR,
      title: 'Node.js event-loop lag / GC pressure aligned with latency degradation',
      description: `Observed Node.js runtime saturation during elevated response times (${classification.replace(/_/g, ' ')}). ${epistemologicalReason}`,
      metricName: (eventLoopFinding || gcFinding).metricName,
      endpointName: endpointRegs[0]?.endpointName || null,
      baselineValue: (eventLoopFinding || gcFinding).baselineValue,
      observedValue: (eventLoopFinding || gcFinding).observedValue,
      absoluteDelta: (eventLoopFinding || gcFinding).absoluteDelta,
      percentageDelta: (eventLoopFinding || gcFinding).percentageDelta,
      thresholdValue: (eventLoopFinding || gcFinding).thresholdValue,
      unit: 'ms',
      observationWindow,
      evidenceRefs: fullRefs,
      dataCoverage: 'available',
      confidenceLevel,
      details: {
        classification,
        correlationLevel: corrLevel,
        correlationStrength,
        evidenceQuality,
        causationProven,
        epistemologicalReason,
      },
    });

    deterministicHypotheses.push({
      hypothesisUid: 'HYP-DET-RUNTIME-01',
      source: 'deterministic',
      rankOrder: deterministicHypotheses.length + 1,
      title: 'Node.js event-loop blocking or excessive V8 GC pauses',
      description: `Synchronous CPU work, large JSON payload serialization, or memory allocation churn may be blocking the Node.js event loop (${classification.replace(/_/g, ' ')}).`,
      suspectedComponent: 'nodejs_runtime',
      supportingEvidence: fullRefs,
      contradictingEvidence: [],
      confidenceLevel,
      confidenceType: 'statistical_evidence',
      alternativeExplanations: [
        'Container CPU throttling starving the Node.js main thread rather than application code blocking directly.',
      ],
      recommendedInvestigation: [
        'Capture a CPU flamegraph / V8 profile during steady-state load.',
        'Inspect synchronous middleware, crypto/compression routines, and large object allocations.',
      ],
      dataLimitations: causationProven ? [] : [`Classification is '${classification}' (correlation='${corrLevel}').`],
      validationStatus: 'verified',
    });
  }

  // Chain 3: Compute CPU Saturation <-> Throughput Drop / Latency Increase
  if (cpuFinding && (latencyReg || throughputReg)) {
    const supporting = [
      ...(cpuFinding.evidenceRefs || []),
      ...(latencyReg?.evidenceRefs || []),
      ...(throughputReg?.evidenceRefs || []),
    ];
    const uniqueRefs = [...new Set(supporting)];
    const cpuSignals = [cpuFinding, latencyReg, throughputReg].filter(Boolean).length;
    const hasDirectCpuMechanism = cpuFinding.severity === 'critical' && Boolean(latencyReg && throughputReg);
    const assessment = classifyBottleneckEvidence({
      correlationLevel: corrLevel,
      hasPrimaryImpact: Boolean(latencyReg || throughputReg),
      corroboratingSignalCount: cpuSignals - 1, // exclude one primary to count corroborating signals
      hasDirectMechanismEvidence: hasDirectCpuMechanism,
      dataAvailability: 'available',
    });
    const { classification, evidenceQuality, correlationStrength, causationProven, confidenceLevel, epistemologicalReason } = assessment;

    const cpuBnUid = registerEvidence({
      domain: 'infrastructure',
      evidenceType: 'cross_domain_cpu_bottleneck',
      classification,
      metricName: 'infra.cpu.utilization',
      observedValue: cpuFinding.observedValue,
      baselineValue: cpuFinding.baselineValue,
      unit: '%',
      observationWindow,
      sourceProvider: telemetry?.providerType || 'datadog',
      correlationLevel: corrLevel,
      summaryText: `CPU reached ${cpuFinding.observedValue}% while load-test performance degraded (${classification}). ${epistemologicalReason}`,
      details: { evidenceQuality, correlationStrength, causationProven, epistemologicalReason },
    });
    const fullRefs = [...new Set([...uniqueRefs, cpuBnUid])];

    evidenceChains.push({
      chainId: 'chain-cpu-saturation',
      classification,
      evidenceQuality,
      correlationStrength,
      causationProven,
      epistemologicalReason,
      facts: [cpuFinding.title, ...(latencyReg ? [latencyReg.title] : []), ...(throughputReg ? [throughputReg.title] : [])],
      evidenceRefs: fullRefs,
    });

    bottleneckFindings.push({
      findingUid: 'bn-cross-domain-cpu',
      findingType: 'bottleneck',
      detectorName: 'bottleneckAnalysisService',
      algorithmVersion: ALGORITHM_VERSION,
      category: 'Cross-Domain Bottleneck — Compute CPU',
      severity: classification === BOTTLENECK_CLASSIFICATIONS.CONFIRMED_BOTTLENECK
        ? FINDING_SEVERITIES.CRITICAL
        : FINDING_SEVERITIES.MAJOR,
      title: 'Compute CPU saturation coinciding with application performance degradation',
      description: `CPU reached ${cpuFinding.observedValue}% while load-test performance degraded (${classification.replace(/_/g, ' ')}). ${epistemologicalReason}`,
      metricName: 'infra.cpu.utilization',
      endpointName: endpointRegs[0]?.endpointName || null,
      baselineValue: cpuFinding.baselineValue,
      observedValue: cpuFinding.observedValue,
      absoluteDelta: cpuFinding.absoluteDelta,
      percentageDelta: cpuFinding.percentageDelta,
      thresholdValue: cpuFinding.thresholdValue,
      unit: '%',
      observationWindow,
      evidenceRefs: fullRefs,
      dataCoverage: 'available',
      confidenceLevel,
      details: {
        classification,
        correlationLevel: corrLevel,
        correlationStrength,
        evidenceQuality,
        causationProven,
        epistemologicalReason,
      },
    });

    deterministicHypotheses.push({
      hypothesisUid: 'HYP-DET-CPU-01',
      source: 'deterministic',
      rankOrder: deterministicHypotheses.length + 1,
      title: 'Application compute CPU saturation under concurrent load',
      description: `Peak CPU utilization (${cpuFinding.observedValue}%) aligned with degraded latency/throughput (${classification.replace(/_/g, ' ')}).`,
      suspectedComponent: 'application_compute',
      supportingEvidence: fullRefs,
      contradictingEvidence: [],
      confidenceLevel,
      confidenceType: 'statistical_evidence',
      alternativeExplanations: [
        'Noisy-neighbor host contention or container CPU quota throttling.',
      ],
      recommendedInvestigation: [
        'Check container CPU throttling counters (cfs_throttled_time) and inspect hot functions via CPU profiling.',
      ],
      dataLimitations: causationProven ? [] : [`Classification is '${classification}' (correlation='${corrLevel}').`],
      validationStatus: 'verified',
    });
  }

  // Chain 4: Endurance Memory Growth
  if (memGrowthFinding || memFinding) {
    const target = memGrowthFinding || memFinding;
    deterministicHypotheses.push({
      hypothesisUid: 'HYP-DET-MEM-01',
      source: 'deterministic',
      rankOrder: deterministicHypotheses.length + 1,
      title: 'Memory pressure or retention growth during sustained execution',
      description: target.description,
      suspectedComponent: 'application_memory',
      supportingEvidence: target.evidenceRefs || [],
      contradictingEvidence: [],
      confidenceLevel: target.confidenceLevel || 'medium',
      confidenceType: 'statistical_evidence',
      alternativeExplanations: [
        'Warm-up cache population stabilizing after initial traffic ramp.',
      ],
      recommendedInvestigation: [
        'Capture two V8 heap snapshots separated by 15 minutes during endurance load and compare retained object retainers.',
      ],
      dataLimitations: [],
      validationStatus: 'verified',
    });
  }

  // Fallback Hypothesis when JMeter regression occurred but P5 telemetry was unavailable
  if (deterministicHypotheses.length === 0 && (latencyReg || errorReg || throughputReg || endpointRegs.length > 0)) {
    const refs = [
      ...(latencyReg?.evidenceRefs || []),
      ...(errorReg?.evidenceRefs || []),
      ...(throughputReg?.evidenceRefs || []),
      ...(endpointRegs[0]?.evidenceRefs || []),
      ...(traceEvidenceUid ? [traceEvidenceUid] : []),
    ];
    deterministicHypotheses.push({
      hypothesisUid: 'HYP-DET-APP-01',
      source: 'deterministic',
      rankOrder: 1,
      title: endpointRegs.length > 0
        ? `Localized regression on endpoint ${endpointRegs[0].endpointName}`
        : 'Application performance regression observed without corroborating infrastructure/DB telemetry',
      description: 'Measured JMeter performance degraded compared to baseline, but infrastructure/database/runtime telemetry was unavailable or within normal bounds.',
      suspectedComponent: endpointRegs.length > 0 ? `endpoint:${endpointRegs[0].endpointName}` : 'application_service',
      supportingEvidence: [...new Set(refs)],
      contradictingEvidence: [],
      confidenceLevel: 'low',
      confidenceType: 'statistical_evidence',
      alternativeExplanations: [
        'Application code/query change, downstream third-party dependency latency, or changed dataset/workload characteristics.',
      ],
      recommendedInvestigation: [
        'Verify Datadog/observability mapping is active for this application and collect infrastructure + DB metrics on a re-run.',
        'Compare deployment version and recent code commits since the baseline run.',
      ],
      dataLimitations: [
        'Correlated infrastructure, database, and runtime telemetry was unavailable or incomplete for this run.',
      ],
      validationStatus: 'verified',
    });
  }

  return {
    bottleneckFindings,
    deterministicHypotheses,
    evidenceChains,
    traceSummary,
  };
}

module.exports = {
  BOTTLENECK_CLASSIFICATIONS,
  classifyBottleneckEvidence,
  summarizeSlowTraces,
  analyzeCrossDomainBottlenecks,
};
