const os = require('os');
const { tagActiveSpan } = require('../monitoring/tracer');
const { dogstatsd } = require('../monitoring/dogstatsd');

const MAX_SAMPLES_PER_ENDPOINT = 1000;
const MAX_HISTORY_POINTS = 120;

function computePercentile(samples, p) {
  if (!samples.length) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[index].toFixed(2));
}

function normalizeRouteKey(req) {
  const baseUrl = req.baseUrl || '';
  const routePath = req.route ? req.route.path : req.path || '/';
  return `${req.method} ${baseUrl}${routePath}`;
}

class MetricsCollector {
  constructor() {
    this.reset();
  }

  reset() {
    this.startedAt = new Date();
    this.totalRequests = 0;
    this.errorCount = 0;
    this.activeRequests = 0;
    this.statusCodes = {};
    this.endpoints = new Map();
    this.recentDurations = [];
    this.history = [];
    this.lastHistoryTotalRequests = 0;
    this.lastHistoryErrorCount = 0;
    this.lastHistoryTimestampMs = Date.now();
    this.lastCpuUsage = process.cpuUsage();
    this.lastCpuTimeHr = process.hrtime.bigint();
    this.lastCpuPercent = 0;
  }

  sampleCpuPercent() {
    const nowHr = process.hrtime.bigint();
    const elapsedUs = Number(nowHr - this.lastCpuTimeHr) / 1000;
    if (elapsedUs < 200000) {
      return this.lastCpuPercent;
    }

    const diff = process.cpuUsage(this.lastCpuUsage);
    const totalCpuUs = diff.user + diff.system;
    const cpuCount = Math.max(1, os.cpus().length);
    const pct = Math.min(100, (totalCpuUs / (elapsedUs * cpuCount)) * 100);

    this.lastCpuUsage = process.cpuUsage();
    this.lastCpuTimeHr = nowHr;
    this.lastCpuPercent = Number(pct.toFixed(2));
    return this.lastCpuPercent;
  }

  middleware() {
    return (req, res, next) => {
      const start = process.hrtime.bigint();
      this.activeRequests += 1;

      const headers = req.headers || {};
      const scenario = headers['x-pedp-scenario'] || 'interactive';
      const testType = headers['x-pedp-test-type'] || 'manual';
      const runId = headers['x-pedp-run-id'] || '';

      tagActiveSpan({
        'pedp.scenario': scenario,
        'pedp.test_type': testType,
        ...(runId ? { 'pedp.test_run_id': runId } : {}),
      });

      res.on('finish', () => {
        const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
        this.activeRequests = Math.max(0, this.activeRequests - 1);
        this.totalRequests += 1;

        const statusCode = res.statusCode;
        const statusKey = String(statusCode);
        this.statusCodes[statusKey] = (this.statusCodes[statusKey] || 0) + 1;

        if (statusCode >= 400) {
          this.errorCount += 1;
        }

        if (this.recentDurations.length >= MAX_SAMPLES_PER_ENDPOINT) {
          this.recentDurations.shift();
        }
        this.recentDurations.push(durationMs);

        const routeKey = normalizeRouteKey(req);
        let entry = this.endpoints.get(routeKey);
        if (!entry) {
          entry = {
            count: 0,
            errorCount: 0,
            totalMs: 0,
            minMs: Infinity,
            maxMs: 0,
            samples: [],
          };
          this.endpoints.set(routeKey, entry);
        }

        entry.count += 1;
        if (statusCode >= 400) {
          entry.errorCount += 1;
        }
        entry.totalMs += durationMs;
        if (durationMs < entry.minMs) entry.minMs = durationMs;
        if (durationMs > entry.maxMs) entry.maxMs = durationMs;
        if (entry.samples.length >= MAX_SAMPLES_PER_ENDPOINT) {
          entry.samples.shift();
        }
        entry.samples.push(durationMs);

        dogstatsd.recordHttpRequest({
          endpoint: routeKey,
          method: req.method,
          statusCode,
          durationMs,
          activeConnections: this.activeRequests,
          testType,
          scenario,
        });
      });

      next();
    };
  }

  recordHistoryPoint() {
    const nowMs = Date.now();
    const elapsedSec = Math.max(0.5, (nowMs - this.lastHistoryTimestampMs) / 1000);
    const deltaRequests = Math.max(0, this.totalRequests - this.lastHistoryTotalRequests);
    const deltaErrors = Math.max(0, this.errorCount - this.lastHistoryErrorCount);
    const throughputRps = Number((deltaRequests / elapsedSec).toFixed(2));
    const intervalErrorRatePct =
      deltaRequests > 0 ? Number(((deltaErrors / deltaRequests) * 100).toFixed(2)) : 0;

    this.lastHistoryTotalRequests = this.totalRequests;
    this.lastHistoryErrorCount = this.errorCount;
    this.lastHistoryTimestampMs = nowMs;

    const mem = process.memoryUsage();
    const totalMemMb = os.totalmem() / (1024 * 1024);
    const freeMemMb = os.freemem() / (1024 * 1024);
    const usedMemPct = totalMemMb > 0 ? Number((((totalMemMb - freeMemMb) / totalMemMb) * 100).toFixed(2)) : 0;
    const avgMs =
      this.recentDurations.length > 0
        ? Number(
            (
              this.recentDurations.reduce((sum, v) => sum + v, 0) / this.recentDurations.length
            ).toFixed(2)
          )
        : 0;

    const point = {
      timestamp: new Date(nowMs).toISOString(),
      totalRequests: this.totalRequests,
      deltaRequests,
      throughputRps,
      activeRequests: this.activeRequests,
      errorCount: this.errorCount,
      errorRatePercent: intervalErrorRatePct,
      avgMs,
      p95Ms: computePercentile(this.recentDurations, 95),
      cpuPercent: this.sampleCpuPercent(),
      rssMb: Number((mem.rss / (1024 * 1024)).toFixed(2)),
      heapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(2)),
      systemMemoryUsedPercent: usedMemPct,
    };

    if (this.history.length >= MAX_HISTORY_POINTS) {
      this.history.shift();
    }
    this.history.push(point);
    return point;
  }

  getSnapshot() {
    const uptimeSeconds = Number(process.uptime().toFixed(2));
    const mem = process.memoryUsage();
    const cpu = process.cpuUsage();
    const cpuPercent = this.sampleCpuPercent();
    const totalMemMb = os.totalmem() / (1024 * 1024);
    const freeMemMb = os.freemem() / (1024 * 1024);
    const usedMemPct = totalMemMb > 0 ? Number((((totalMemMb - freeMemMb) / totalMemMb) * 100).toFixed(2)) : 0;

    const endpointsSummary = {};
    for (const [key, entry] of this.endpoints.entries()) {
      endpointsSummary[key] = {
        count: entry.count,
        errorCount: entry.errorCount,
        avgMs: entry.count > 0 ? Number((entry.totalMs / entry.count).toFixed(2)) : 0,
        minMs: entry.minMs === Infinity ? 0 : Number(entry.minMs.toFixed(2)),
        maxMs: Number(entry.maxMs.toFixed(2)),
        p90Ms: computePercentile(entry.samples, 90),
        p95Ms: computePercentile(entry.samples, 95),
        p99Ms: computePercentile(entry.samples, 99),
      };
    }

    const errorRate =
      this.totalRequests > 0
        ? Number(((this.errorCount / this.totalRequests) * 100).toFixed(2))
        : 0;

    const overallAvgMs =
      this.recentDurations.length > 0
        ? Number(
            (
              this.recentDurations.reduce((sum, v) => sum + v, 0) / this.recentDurations.length
            ).toFixed(2)
          )
        : 0;

    const latestThroughputRps =
      this.history.length > 0
        ? this.history[this.history.length - 1].throughputRps
        : uptimeSeconds > 0
          ? Number((this.totalRequests / uptimeSeconds).toFixed(2))
          : 0;

    return {
      startedAt: this.startedAt.toISOString(),
      uptimeSeconds,
      http: {
        totalRequests: this.totalRequests,
        activeRequests: this.activeRequests,
        throughputRps: latestThroughputRps,
        errorCount: this.errorCount,
        errorRatePercent: errorRate,
        avgMs: overallAvgMs,
        p90Ms: computePercentile(this.recentDurations, 90),
        p95Ms: computePercentile(this.recentDurations, 95),
        p99Ms: computePercentile(this.recentDurations, 99),
        statusCodes: { ...this.statusCodes },
        endpoints: endpointsSummary,
      },
      process: {
        pid: process.pid,
        nodeVersion: process.version,
        cpuCores: os.cpus().length,
        memory: {
          rssMb: Number((mem.rss / (1024 * 1024)).toFixed(2)),
          heapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(2)),
          heapTotalMb: Number((mem.heapTotal / (1024 * 1024)).toFixed(2)),
          externalMb: Number((mem.external / (1024 * 1024)).toFixed(2)),
          systemTotalMb: Number(totalMemMb.toFixed(2)),
          systemFreeMb: Number(freeMemMb.toFixed(2)),
          systemUsedPercent: usedMemPct,
        },
        cpu: {
          percent: cpuPercent,
          userMs: Number((cpu.user / 1000).toFixed(2)),
          systemMs: Number((cpu.system / 1000).toFixed(2)),
        },
      },
      history: [...this.history],
    };
  }
}

const metricsCollector = new MetricsCollector();

module.exports = {
  MetricsCollector,
  metricsCollector,
  computePercentile,
};
