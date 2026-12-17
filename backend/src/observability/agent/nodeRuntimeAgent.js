/**
 * PEDP P5 — Optional Lightweight Node.js Runtime Monitoring Agent
 *
 * Designed for opt-in instrumentation of Node.js target applications (never
 * automatically installed into external systems).
 *
 * Design guarantees:
 *   - Zero third-party dependencies (Node.js built-in `perf_hooks` & `os` only).
 *   - Low overhead with configurable sampling interval (default 5000ms).
 *   - NEVER inspects HTTP request payloads, headers, cookies, or credentials.
 *   - NEVER blocks or interferes with application request processing.
 *   - Exposes normalized Node.js runtime telemetry:
 *       eventLoopLagMs (mean/p95/max), heapUsedMb, heapTotalMb, externalMb,
 *       rssMb, gcDurationMs, gcFrequencyPerSec, processCpuPercent, uptimeSec.
 */

const os = require('os');
const { monitorEventLoopDelay, PerformanceObserver, constants } = require('perf_hooks');

class NodeRuntimeMonitoringAgent {
  constructor(options = {}) {
    this.sampleIntervalMs = Math.max(1000, Number(options.sampleIntervalMs || 5000));
    this.resolutionMs = Math.max(10, Math.min(100, Number(options.resolutionMs || 20)));
    this.running = false;
    this.elHistogram = null;
    this.gcObserver = null;
    this.timer = null;

    this.gcCountWindow = 0;
    this.gcDurationMsWindow = 0;
    this.lastSampleTimeMs = Date.now();
    this.lastCpuUsage = process.cpuUsage();
    this.lastCpuHr = process.hrtime.bigint();

    this.latestSnapshot = this._buildEmptySnapshot();
  }

  _buildEmptySnapshot() {
    const mem = process.memoryUsage();
    return {
      runtime: 'nodejs',
      nodeVersion: process.version,
      timestampUtc: new Date().toISOString(),
      eventLoopLagMs: { mean: 0, p95: 0, max: 0 },
      heapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(2)),
      heapTotalMb: Number((mem.heapTotal / (1024 * 1024)).toFixed(2)),
      externalMb: Number((mem.external / (1024 * 1024)).toFixed(2)),
      rssMb: Number((mem.rss / (1024 * 1024)).toFixed(2)),
      gcDurationMs: 0,
      gcFrequencyPerSec: 0,
      processCpuPercent: 0,
      uptimeSec: Math.floor(process.uptime()),
    };
  }

  start() {
    if (this.running) return this;
    this.running = true;

    try {
      this.elHistogram = monitorEventLoopDelay({ resolution: this.resolutionMs });
      this.elHistogram.enable();
    } catch (_) {
      this.elHistogram = null;
    }

    try {
      this.gcObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          this.gcCountWindow += 1;
          this.gcDurationMsWindow += Number(entry.duration || 0);
        }
      });
      this.gcObserver.observe({ entryTypes: ['gc'], buffered: false });
    } catch (_) {
      this.gcObserver = null;
    }

    this.sampleNow();
    this.timer = setInterval(() => this.sampleNow(), this.sampleIntervalMs);
    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
    return this;
  }

  sampleNow() {
    const nowMs = Date.now();
    const elapsedSec = Math.max(0.001, (nowMs - this.lastSampleTimeMs) / 1000);
    const mem = process.memoryUsage();

    const nowHr = process.hrtime.bigint();
    const cpuElapsedUs = Math.max(1, Number(nowHr - this.lastCpuHr) / 1000);
    const cpuDiff = process.cpuUsage(this.lastCpuUsage);
    const cpuCores = Math.max(1, os.cpus().length);
    const cpuPct = Math.min(100, ((cpuDiff.user + cpuDiff.system) / (cpuElapsedUs * cpuCores)) * 100);
    this.lastCpuUsage = process.cpuUsage();
    this.lastCpuHr = nowHr;

    let elMean = 0;
    let elP95 = 0;
    let elMax = 0;
    if (this.elHistogram) {
      elMean = Number((this.elHistogram.mean / 1e6).toFixed(3));
      elP95 = Number((this.elHistogram.percentile(95) / 1e6).toFixed(3));
      elMax = Number((this.elHistogram.max / 1e6).toFixed(3));
      this.elHistogram.reset();
    }

    const gcCount = this.gcCountWindow;
    const gcDuration = this.gcDurationMsWindow;
    this.gcCountWindow = 0;
    this.gcDurationMsWindow = 0;
    this.lastSampleTimeMs = nowMs;

    this.latestSnapshot = {
      runtime: 'nodejs',
      nodeVersion: process.version,
      timestampUtc: new Date(nowMs).toISOString(),
      eventLoopLagMs: {
        mean: Number.isFinite(elMean) ? elMean : 0,
        p95: Number.isFinite(elP95) ? elP95 : 0,
        max: Number.isFinite(elMax) ? elMax : 0,
      },
      heapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(2)),
      heapTotalMb: Number((mem.heapTotal / (1024 * 1024)).toFixed(2)),
      externalMb: Number((mem.external / (1024 * 1024)).toFixed(2)),
      rssMb: Number((mem.rss / (1024 * 1024)).toFixed(2)),
      gcDurationMs: Number(gcDuration.toFixed(3)),
      gcFrequencyPerSec: Number((gcCount / elapsedSec).toFixed(4)),
      processCpuPercent: Number(cpuPct.toFixed(2)),
      uptimeSec: Math.floor(process.uptime()),
    };

    return this.latestSnapshot;
  }

  getSnapshot() {
    return { ...this.latestSnapshot };
  }

  /**
   * Optional Express route handler for opt-in target Node.js applications.
   * Exposes ONLY normalized runtime metrics — zero request/secret data.
   */
  expressHandler() {
    return (_req, res) => {
      res.status(200).json({ data: this.getSnapshot() });
    };
  }

  stop() {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.elHistogram) {
      try {
        this.elHistogram.disable();
      } catch (_) {}
      this.elHistogram = null;
    }
    if (this.gcObserver) {
      try {
        this.gcObserver.disconnect();
      } catch (_) {}
      this.gcObserver = null;
    }
  }
}

const nodeRuntimeAgent = new NodeRuntimeMonitoringAgent();

module.exports = {
  NodeRuntimeMonitoringAgent,
  nodeRuntimeAgent,
  GC_CONSTANTS: constants,
};
