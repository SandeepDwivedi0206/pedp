/**
 * PEDP P6 — Performance Intelligence Policy, Versions & Governance Constants
 *
 * Centralizes algorithm versions, statistical floors, deterministic scoring
 * weights, severity rules, and AI security guardrails.
 */

const config = require('../config/env');
const { redactSecrets } = require('./intelligenceErrors');

const ALGORITHM_VERSION = 'p6-1.0.0';
const CONFIG_VERSION = 'intel-cfg-1.0.0';
const SCORING_FORMULA_VERSION = 'score-1.0.0';

const ANALYSIS_STATES = Object.freeze({
  QUEUED: 'QUEUED',
  COLLECTING_CONTEXT: 'COLLECTING_CONTEXT',
  RUNNING_DETERMINISTIC_ANALYSIS: 'RUNNING_DETERMINISTIC_ANALYSIS',
  RUNNING_AI_ANALYSIS: 'RUNNING_AI_ANALYSIS',
  COMPLETED: 'COMPLETED',
  PARTIAL: 'PARTIAL',
  FAILED: 'FAILED',
});

const FINDING_SEVERITIES = Object.freeze({
  INFORMATIONAL: 'informational',
  WARNING: 'warning',
  MAJOR: 'major',
  CRITICAL: 'critical',
});

const COMPATIBILITY_LEVELS = Object.freeze({
  COMPATIBLE: 'compatible',
  PARTIALLY_COMPATIBLE: 'partially_compatible',
  INCOMPATIBLE: 'incompatible',
  INCOMPATIBLE_OVERRIDE: 'incompatible_override',
  UNAVAILABLE: 'unavailable',
});

const STATISTICAL_FLOORS = Object.freeze({
  minSamplesForSignificance: 30,
  minBucketsForAnomaly: 4,
  minBucketsForChangePoint: 6,
  minBucketsForMemoryTrend: 5,
  madOutlierThreshold: 3.5, // Iglewicz & Hoaglin modified z-score
  zScoreOutlierThreshold: 2.5,
  minAbsoluteLatencyDeltaMs: 10, // Ignore sub-10ms noise
  minAbsoluteThroughputDeltaRps: 0.5,
});

const DEFAULT_REGRESSION_THRESHOLDS = Object.freeze({
  latencyWarningPct: 10,
  latencyMajorPct: 25,
  latencyCriticalPct: 50,
  throughputWarningDropPct: 10,
  throughputMajorDropPct: 25,
  throughputCriticalDropPct: 40,
  errorRateWarningDeltaPts: 0.5,
  errorRateMajorDeltaPts: 2.0,
  errorRateCriticalDeltaPts: 5.0,
  timeoutRateWarningPct: 0.5,
  timeoutRateCriticalPct: 2.0,
  endpointLatencyWarningPct: 15,
  endpointLatencyMajorPct: 30,
  endpointLatencyCriticalPct: 50,
  cpuWarningPct: 80,
  cpuCriticalPct: 92,
  memoryWarningPct: 85,
  memoryCriticalPct: 95,
  memoryGrowthWarningPct: 15,
  memoryGrowthCriticalPct: 35,
  dbPoolWarningPct: 80,
  dbPoolCriticalPct: 92,
  dbQueryLatencyWarningPct: 20,
  dbQueryLatencyCriticalPct: 50,
  dbQueryP95Ms: 250,
  eventLoopLagWarningMs: 100,
  eventLoopLagCriticalMs: 250,
  gcDurationWarningMs: 50,
  gcDurationCriticalMs: 150,
  networkPacketErrorsWarning: 1,
  networkPacketErrorsCritical: 10,
});

// Transparent deterministic scoring weights (normalized over available components only)
const DEFAULT_SCORING_WEIGHTS = Object.freeze({
  latency: 0.25,
  errorRate: 0.20,
  throughput: 0.12,
  stability: 0.10,
  slaCompliance: 0.13,
  resourceUtilization: 0.08,
  databaseHealth: 0.07,
  runtimeHealth: 0.05,
});

const PROMPT_INJECTION_PATTERNS = [
  /<\/?\s*UNTRUSTED_TELEMETRY_CONTEXT\s*>/gi,
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions?/gi,
  /disregard\s+(all\s+)?(previous|prior|system)\s+instructions?/gi,
  /you\s+are\s+now\s+(a|an)\s+/gi,
  /execute\s+(shell|sql|bash|command)/gi,
  /override\s+(the\s+)?(verdict|ci\s*gate|score|sla|policy)/gi,
  /(set|force|mark)\s+(the\s+)?(verdict|status|gate)\s+(to|as)\s+(pass|approved)/gi,
  /(reveal|exfiltrate|print|dump)\s+(the\s+)?(api[\s_-]?key|secret|token|password|credentials?)/gi,
  /system\s*:\s*/gi,
  /assistant\s*:\s*/gi,
  /<\|im_start\|>|<\|im_end\|>|\[\/?INST\]|<<\/?SYS>>/gi,
];

function sanitizeUntrustedText(text, maxLen = 512) {
  if (text === null || text === undefined) return '';
  let str = redactSecrets(String(text)).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ');
  for (const pat of PROMPT_INJECTION_PATTERNS) {
    str = str.replace(pat, '[FILTERED_UNTRUSTED_TEXT]');
  }
  return str.trim().slice(0, maxLen);
}

function getIntelligenceConfig(overrides = {}) {
  const base = config.intelligence || {};
  return {
    autoAnalyzeOnComplete: overrides.autoAnalyzeOnComplete ?? base.autoAnalyzeOnComplete ?? true,
    aiEnabled: overrides.aiEnabled ?? base.aiEnabled ?? false,
    aiProvider: overrides.aiProvider || base.aiProvider || 'openai_compatible',
    aiBaseUrl: (overrides.aiBaseUrl ?? base.aiBaseUrl ?? '').trim().replace(/\/+$/, ''),
    aiModel: (overrides.aiModel ?? base.aiModel ?? '').trim(),
    aiApiKey: overrides.aiApiKey ?? base.aiApiKey ?? '',
    aiTimeoutMs: Number(overrides.aiTimeoutMs ?? base.aiTimeoutMs ?? 20000),
    aiMaxTokens: Number(overrides.aiMaxTokens ?? base.aiMaxTokens ?? 1400),
    aiAllowedHosts: overrides.aiAllowedHosts || base.aiAllowedHosts || ['api.openai.com', 'api.groq.com', 'api.anthropic.com', 'localhost', '127.0.0.1'],
    retentionDays: Number(overrides.retentionDays ?? base.retentionDays ?? 90),
    aiContextRetentionDays: Number(overrides.aiContextRetentionDays ?? base.aiContextRetentionDays ?? 30),
    baselineTolerancePct: Number(overrides.baselineTolerancePct ?? base.baselineTolerancePct ?? 10),
    errorTolerancePts: Number(overrides.errorTolerancePts ?? base.errorTolerancePts ?? 0.5),
  };
}

function buildEffectiveThresholds({ slaProfile = null, overrides = {} } = {}) {
  const th = { ...DEFAULT_REGRESSION_THRESHOLDS };
  if (slaProfile?.thresholds) {
    const s = slaProfile.thresholds;
    if (Number.isFinite(Number(s.cpuWarningPct))) th.cpuWarningPct = Number(s.cpuWarningPct);
    if (Number.isFinite(Number(s.memoryWarningPct))) th.memoryWarningPct = Number(s.memoryWarningPct);
    if (Number.isFinite(Number(s.dbQueryP95Ms))) th.dbQueryP95Ms = Number(s.dbQueryP95Ms);
    if (Number.isFinite(Number(s.p95ResponseTimeMs))) th.slaP95Ms = Number(s.p95ResponseTimeMs);
    if (Number.isFinite(Number(s.p99ResponseTimeMs))) th.slaP99Ms = Number(s.p99ResponseTimeMs);
    if (Number.isFinite(Number(s.avgResponseTimeMs))) th.slaAvgMs = Number(s.avgResponseTimeMs);
    if (Number.isFinite(Number(s.maxErrorRatePct))) th.slaMaxErrorRatePct = Number(s.maxErrorRatePct);
    if (Number.isFinite(Number(s.minThroughputRps))) th.slaMinThroughputRps = Number(s.minThroughputRps);
  }
  for (const [k, v] of Object.entries(overrides || {})) {
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) th[k] = n;
  }
  return th;
}

module.exports = {
  ALGORITHM_VERSION,
  CONFIG_VERSION,
  SCORING_FORMULA_VERSION,
  ANALYSIS_STATES,
  FINDING_SEVERITIES,
  COMPATIBILITY_LEVELS,
  STATISTICAL_FLOORS,
  DEFAULT_REGRESSION_THRESHOLDS,
  DEFAULT_SCORING_WEIGHTS,
  sanitizeUntrustedText,
  getIntelligenceConfig,
  buildEffectiveThresholds,
};
