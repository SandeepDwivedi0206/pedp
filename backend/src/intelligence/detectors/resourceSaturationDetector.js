/**
 * PEDP P6 — Infrastructure Resource Saturation Detector
 * Evaluates CPU, memory, disk I/O, network saturation, and container limits/restarts.
 */

const { ALGORITHM_VERSION, FINDING_SEVERITIES } = require('../intelligencePolicy');
const { toFinite, round } = require('../statisticalAnalysisService');

function readAvail(telemetry, metricName, stat = 'max') {
  const m = telemetry?.summary?.metricSummaries?.[metricName];
  if (!m || m.availability !== 'available') return null;
  return toFinite(m[stat] ?? m.peak ?? m.max ?? m.avg);
}

function detectResourceSaturation({ telemetry, baselineComparison, thresholds, observationWindow, registerEvidence }) {
  const findings = [];
  if (!telemetry?.summary?.metricSummaries) return findings;

  const provider = telemetry.providerType || 'datadog';
  const corrLevel = telemetry.correlation?.level || 'approximate_time_window';

  // 1. CPU Saturation
  const cpuPeak =
    readAvail(telemetry, 'infra.cpu.utilization', 'max') ??
    readAvail(telemetry, 'infra.container.cpu', 'max');
  if (cpuPeak !== null && cpuPeak >= thresholds.cpuWarningPct) {
    const baseCpu = baselineComparison?.metricDeltas?.['infra.cpu.utilization']?.baselineValue ?? null;
    const severity = cpuPeak >= thresholds.cpuCriticalPct ? FINDING_SEVERITIES.CRITICAL : FINDING_SEVERITIES.WARNING;
    const evidenceUid = registerEvidence({
      domain: 'infrastructure',
      evidenceType: 'cpu_saturation',
      classification: 'observed_fact',
      metricName: 'infra.cpu.utilization',
      observedValue: round(cpuPeak, 2),
      baselineValue: baseCpu,
      unit: '%',
      observationWindow,
      sourceProvider: provider,
      correlationLevel: corrLevel,
      summaryText: `Compute CPU utilization peaked at ${round(cpuPeak, 2)}% (threshold ${thresholds.cpuWarningPct}%).`,
    });
    findings.push({
      findingUid: 'reg-infra-cpu-saturation',
      findingType: 'regression',
      detectorName: 'resourceSaturationDetector',
      algorithmVersion: ALGORITHM_VERSION,
      category: 'Infrastructure — CPU',
      severity,
      title: `CPU saturation detected (${round(cpuPeak, 1)}% peak)`,
      description: `Application host/container CPU utilization reached ${round(cpuPeak, 2)}%, breaching the ${thresholds.cpuWarningPct}% warning threshold.`,
      metricName: 'infra.cpu.utilization',
      endpointName: null,
      baselineValue: baseCpu,
      observedValue: round(cpuPeak, 2),
      absoluteDelta: baseCpu !== null ? round(cpuPeak - baseCpu, 2) : round(cpuPeak - thresholds.cpuWarningPct, 2),
      percentageDelta: baseCpu && baseCpu > 0 ? round(((cpuPeak - baseCpu) / baseCpu) * 100, 2) : null,
      thresholdValue: thresholds.cpuWarningPct,
      unit: '%',
      observationWindow,
      evidenceRefs: [evidenceUid],
      dataCoverage: 'available',
      confidenceLevel: corrLevel === 'exact' || corrLevel === 'strong_mapping' ? 'high' : 'medium',
      details: { correlationLevel: corrLevel },
    });
  }

  // 2. Memory Pressure
  const memPeak =
    readAvail(telemetry, 'infra.memory.utilization', 'max') ??
    readAvail(telemetry, 'infra.container.memory', 'max');
  if (memPeak !== null && memPeak >= thresholds.memoryWarningPct) {
    const baseMem = baselineComparison?.metricDeltas?.['infra.memory.utilization']?.baselineValue ?? null;
    const severity = memPeak >= thresholds.memoryCriticalPct ? FINDING_SEVERITIES.CRITICAL : FINDING_SEVERITIES.WARNING;
    const evidenceUid = registerEvidence({
      domain: 'infrastructure',
      evidenceType: 'memory_pressure',
      classification: 'observed_fact',
      metricName: 'infra.memory.utilization',
      observedValue: round(memPeak, 2),
      baselineValue: baseMem,
      unit: '%',
      observationWindow,
      sourceProvider: provider,
      correlationLevel: corrLevel,
      summaryText: `Memory utilization peaked at ${round(memPeak, 2)}% (threshold ${thresholds.memoryWarningPct}%).`,
    });
    findings.push({
      findingUid: 'reg-infra-memory-pressure',
      findingType: 'regression',
      detectorName: 'resourceSaturationDetector',
      algorithmVersion: ALGORITHM_VERSION,
      category: 'Infrastructure — Memory',
      severity,
      title: `High memory pressure (${round(memPeak, 1)}% peak)`,
      description: `Host/container memory utilization reached ${round(memPeak, 2)}%, exceeding ${thresholds.memoryWarningPct}%.`,
      metricName: 'infra.memory.utilization',
      endpointName: null,
      baselineValue: baseMem,
      observedValue: round(memPeak, 2),
      absoluteDelta: baseMem !== null ? round(memPeak - baseMem, 2) : round(memPeak - thresholds.memoryWarningPct, 2),
      percentageDelta: baseMem && baseMem > 0 ? round(((memPeak - baseMem) / baseMem) * 100, 2) : null,
      thresholdValue: thresholds.memoryWarningPct,
      unit: '%',
      observationWindow,
      evidenceRefs: [evidenceUid],
      dataCoverage: 'available',
      confidenceLevel: corrLevel === 'exact' || corrLevel === 'strong_mapping' ? 'high' : 'medium',
      details: { correlationLevel: corrLevel },
    });
  }

  // 3. Container Restarts
  const restarts = readAvail(telemetry, 'infra.container.restarts', 'sum') ?? readAvail(telemetry, 'infra.container.restarts', 'max');
  if (restarts !== null && restarts > 0) {
    const evidenceUid = registerEvidence({
      domain: 'infrastructure',
      evidenceType: 'container_restarts',
      classification: 'observed_fact',
      metricName: 'infra.container.restarts',
      observedValue: round(restarts, 0),
      baselineValue: 0,
      unit: 'count',
      observationWindow,
      sourceProvider: provider,
      correlationLevel: corrLevel,
      summaryText: `${round(restarts, 0)} container restart(s) occurred during the test execution window.`,
    });
    findings.push({
      findingUid: 'reg-infra-container-restarts',
      findingType: 'regression',
      detectorName: 'resourceSaturationDetector',
      algorithmVersion: ALGORITHM_VERSION,
      category: 'Infrastructure — Containers',
      severity: FINDING_SEVERITIES.CRITICAL,
      title: `Container restarts detected (${round(restarts, 0)})`,
      description: `Observed ${round(restarts, 0)} container restart(s) during the load window, indicating OOM kills or liveness failures.`,
      metricName: 'infra.container.restarts',
      endpointName: null,
      baselineValue: 0,
      observedValue: round(restarts, 0),
      absoluteDelta: round(restarts, 0),
      percentageDelta: null,
      thresholdValue: 0,
      unit: 'count',
      observationWindow,
      evidenceRefs: [evidenceUid],
      dataCoverage: 'available',
      confidenceLevel: 'high',
      details: { correlationLevel: corrLevel },
    });
  }

  // 4. Network Saturation / Packet Errors
  const netErrors = readAvail(telemetry, 'infra.network.packet_errors', 'max');
  if (netErrors !== null && netErrors >= thresholds.networkPacketErrorsWarning) {
    const evidenceUid = registerEvidence({
      domain: 'infrastructure',
      evidenceType: 'network_saturation',
      classification: 'observed_fact',
      metricName: 'infra.network.packet_errors',
      observedValue: round(netErrors, 2),
      baselineValue: null,
      unit: 'count/s',
      observationWindow,
      sourceProvider: provider,
      correlationLevel: corrLevel,
      summaryText: `Network packet errors reached ${round(netErrors, 2)}/s during load execution.`,
    });
    findings.push({
      findingUid: 'reg-infra-network-saturation',
      findingType: 'regression',
      detectorName: 'resourceSaturationDetector',
      algorithmVersion: ALGORITHM_VERSION,
      category: 'Infrastructure — Network',
      severity: netErrors >= thresholds.networkPacketErrorsCritical ? FINDING_SEVERITIES.CRITICAL : FINDING_SEVERITIES.WARNING,
      title: `Network packet errors / saturation (${round(netErrors, 2)}/s)`,
      description: `Network interface reported ${round(netErrors, 2)} packet errors/sec during the test window.`,
      metricName: 'infra.network.packet_errors',
      endpointName: null,
      baselineValue: null,
      observedValue: round(netErrors, 2),
      absoluteDelta: round(netErrors, 2),
      percentageDelta: null,
      thresholdValue: thresholds.networkPacketErrorsWarning,
      unit: 'count/s',
      observationWindow,
      evidenceRefs: [evidenceUid],
      dataCoverage: 'available',
      confidenceLevel: 'medium',
      details: { correlationLevel: corrLevel },
    });
  }

  // 5. Disk Utilization Saturation
  const diskUtil = readAvail(telemetry, 'infra.disk.utilization', 'max');
  if (diskUtil !== null && diskUtil >= 85) {
    const evidenceUid = registerEvidence({
      domain: 'infrastructure',
      evidenceType: 'disk_saturation',
      classification: 'observed_fact',
      metricName: 'infra.disk.utilization',
      observedValue: round(diskUtil, 2),
      baselineValue: null,
      unit: '%',
      observationWindow,
      sourceProvider: provider,
      correlationLevel: corrLevel,
      summaryText: `Disk utilization reached ${round(diskUtil, 2)}% during the execution window.`,
    });
    findings.push({
      findingUid: 'reg-infra-disk-saturation',
      findingType: 'regression',
      detectorName: 'resourceSaturationDetector',
      algorithmVersion: ALGORITHM_VERSION,
      category: 'Infrastructure — Storage',
      severity: diskUtil >= 95 ? FINDING_SEVERITIES.CRITICAL : FINDING_SEVERITIES.WARNING,
      title: `High disk utilization (${round(diskUtil, 1)}%)`,
      description: `Storage utilization peaked at ${round(diskUtil, 2)}%.`,
      metricName: 'infra.disk.utilization',
      endpointName: null,
      baselineValue: null,
      observedValue: round(diskUtil, 2),
      absoluteDelta: round(diskUtil - 85, 2),
      percentageDelta: null,
      thresholdValue: 85,
      unit: '%',
      observationWindow,
      evidenceRefs: [evidenceUid],
      dataCoverage: 'available',
      confidenceLevel: 'medium',
      details: { correlationLevel: corrLevel },
    });
  }

  return findings;
}

module.exports = { detectResourceSaturation };
