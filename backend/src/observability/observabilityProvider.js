/**
 * PEDP P5 — Engine-Independent Observability Provider Contract & Canonical Metric Catalog
 *
 * Defines normalized provider contracts and domain constants completely decoupled
 * from Datadog-specific schemas so future providers (Prometheus, OpenTelemetry, etc.)
 * can register seamlessly via observabilityRegistry.js.
 */

const TELEMETRY_DOMAINS = Object.freeze({
  APM: 'apm',
  INFRASTRUCTURE: 'infrastructure',
  DATABASE: 'database',
  RUNTIME: 'runtime',
});

const AVAILABILITY_STATES = Object.freeze({
  AVAILABLE: 'available',
  PARTIAL: 'partial',
  UNAVAILABLE: 'unavailable',
  UNSUPPORTED: 'unsupported',
});

const CORRELATION_LEVELS = Object.freeze({
  EXACT: 'exact',
  STRONG_MAPPING: 'strong_mapping',
  APPROXIMATE_TIME_WINDOW: 'approximate_time_window',
  UNAVAILABLE: 'unavailable',
});

const EVIDENCE_CLASSIFICATIONS = Object.freeze({
  OBSERVED_FACT: 'observed_fact',
  CORRELATION: 'correlation',
  POSSIBLE_BOTTLENECK: 'possible_bottleneck',
  CONFIRMED_BOTTLENECK: 'confirmed_bottleneck',
});

const COLLECTION_STATUSES = Object.freeze({
  PENDING: 'PENDING',
  RUNNING: 'RUNNING',
  COMPLETED: 'COMPLETED',
  PARTIAL: 'PARTIAL',
  FAILED: 'FAILED',
  SKIPPED: 'SKIPPED',
});

/**
 * Canonical normalized metrics supported across PEDP P5.
 * Providers map their native metric queries onto these canonical names & units.
 */
const CANONICAL_METRICS = Object.freeze({
  // --- Application Performance Monitoring (APM) ---
  'apm.request.throughput': { domain: 'apm', unit: 'req/s', aggregation: 'rate', label: 'Request Throughput' },
  'apm.request.count': { domain: 'apm', unit: 'count', aggregation: 'sum', label: 'Request Count' },
  'apm.error.count': { domain: 'apm', unit: 'count', aggregation: 'sum', label: 'Error Count' },
  'apm.error.rate': { domain: 'apm', unit: 'percent', aggregation: 'avg', label: 'Error Percentage' },
  'apm.latency.avg': { domain: 'apm', unit: 'ms', aggregation: 'avg', label: 'Average Latency' },
  'apm.latency.p50': { domain: 'apm', unit: 'ms', aggregation: 'p50', label: 'Median (p50) Latency', isPercentile: true },
  'apm.latency.p90': { domain: 'apm', unit: 'ms', aggregation: 'p90', label: 'p90 Latency', isPercentile: true },
  'apm.latency.p95': { domain: 'apm', unit: 'ms', aggregation: 'p95', label: 'p95 Latency', isPercentile: true },
  'apm.latency.p99': { domain: 'apm', unit: 'ms', aggregation: 'p99', label: 'p99 Latency', isPercentile: true },
  'apm.endpoint.latency.p95': { domain: 'apm', unit: 'ms', aggregation: 'p95', label: 'Endpoint p95 Latency', isPercentile: true },
  'apm.http.status.count': { domain: 'apm', unit: 'count', aggregation: 'sum', label: 'HTTP Status Distribution' },

  // --- Infrastructure Monitoring (Compute, Network, Storage, Containers) ---
  'infra.cpu.utilization': { domain: 'infrastructure', unit: 'percent', aggregation: 'avg', label: 'CPU Utilization' },
  'infra.cpu.saturation': { domain: 'infrastructure', unit: 'load', aggregation: 'avg', label: 'CPU Saturation (Load)' },
  'infra.memory.utilization': { domain: 'infrastructure', unit: 'percent', aggregation: 'avg', label: 'Memory Utilization' },
  'infra.memory.available': { domain: 'infrastructure', unit: 'MB', aggregation: 'avg', label: 'Available Memory' },
  'infra.process.cpu': { domain: 'infrastructure', unit: 'percent', aggregation: 'avg', label: 'Process CPU' },
  'infra.process.memory': { domain: 'infrastructure', unit: 'MB', aggregation: 'avg', label: 'Process Memory' },
  'infra.network.ingress': { domain: 'infrastructure', unit: 'KB/s', aggregation: 'rate', label: 'Network Ingress' },
  'infra.network.egress': { domain: 'infrastructure', unit: 'KB/s', aggregation: 'rate', label: 'Network Egress' },
  'infra.network.packet_errors': { domain: 'infrastructure', unit: 'count/s', aggregation: 'rate', label: 'Network Packet Errors' },
  'infra.disk.utilization': { domain: 'infrastructure', unit: 'percent', aggregation: 'avg', label: 'Disk Utilization' },
  'infra.disk.io': { domain: 'infrastructure', unit: 'ops/s', aggregation: 'rate', label: 'Disk I/O' },
  'infra.disk.latency': { domain: 'infrastructure', unit: 'ms', aggregation: 'avg', label: 'Disk Read/Write Latency' },
  'infra.container.cpu': { domain: 'infrastructure', unit: 'percent', aggregation: 'avg', label: 'Container CPU' },
  'infra.container.memory': { domain: 'infrastructure', unit: 'MB', aggregation: 'avg', label: 'Container Memory' },
  'infra.container.memory_limit': { domain: 'infrastructure', unit: 'MB', aggregation: 'gauge', label: 'Container Memory Limit' },
  'infra.container.restarts': { domain: 'infrastructure', unit: 'count', aggregation: 'sum', label: 'Container Restarts' },

  // --- Database Monitoring (Target Application DB — Priority PostgreSQL) ---
  'db.connections.active': { domain: 'database', unit: 'count', aggregation: 'avg', label: 'Active DB Connections' },
  'db.connections.idle': { domain: 'database', unit: 'count', aggregation: 'avg', label: 'Idle DB Connections' },
  'db.pool.utilization': { domain: 'database', unit: 'percent', aggregation: 'avg', label: 'DB Connection Pool Utilization' },
  'db.pool.wait_time': { domain: 'database', unit: 'ms', aggregation: 'avg', label: 'DB Connection Wait Time' },
  'db.query.latency': { domain: 'database', unit: 'ms', aggregation: 'avg', label: 'DB Query Latency' },
  'db.query.slow_count': { domain: 'database', unit: 'count', aggregation: 'sum', label: 'Slow Query Indicators' },
  'db.query.throughput': { domain: 'database', unit: 'queries/s', aggregation: 'rate', label: 'DB Query Throughput' },
  'db.locks.waiting': { domain: 'database', unit: 'count', aggregation: 'avg', label: 'DB Lock Waits' },
  'db.deadlocks.count': { domain: 'database', unit: 'count', aggregation: 'sum', label: 'DB Deadlocks' },
  'db.cpu.utilization': { domain: 'database', unit: 'percent', aggregation: 'avg', label: 'DB Host CPU Utilization' },
  'db.memory.utilization': { domain: 'database', unit: 'percent', aggregation: 'avg', label: 'DB Host Memory Utilization' },

  // --- Node.js Runtime Monitoring ---
  'runtime.event_loop.lag': { domain: 'runtime', unit: 'ms', aggregation: 'avg', label: 'Event Loop Lag' },
  'runtime.memory.heap_used': { domain: 'runtime', unit: 'MB', aggregation: 'avg', label: 'Heap Used' },
  'runtime.memory.heap_total': { domain: 'runtime', unit: 'MB', aggregation: 'avg', label: 'Heap Total' },
  'runtime.memory.external': { domain: 'runtime', unit: 'MB', aggregation: 'avg', label: 'External Memory' },
  'runtime.memory.rss': { domain: 'runtime', unit: 'MB', aggregation: 'avg', label: 'Process RSS Memory' },
  'runtime.gc.duration': { domain: 'runtime', unit: 'ms', aggregation: 'avg', label: 'GC Pause Duration' },
  'runtime.gc.frequency': { domain: 'runtime', unit: 'count/s', aggregation: 'rate', label: 'GC Frequency' },
  'runtime.process.cpu': { domain: 'runtime', unit: 'percent', aggregation: 'avg', label: 'Runtime Process CPU' },
  'runtime.process.uptime': { domain: 'runtime', unit: 's', aggregation: 'gauge', label: 'Runtime Process Uptime' },
});

/**
 * Base contract that every observability provider adapter must implement.
 */
class BaseObservabilityProvider {
  constructor(providerConfig = {}) {
    this.providerKey = providerConfig.providerKey || providerConfig.provider_key || 'unknown';
    this.providerType = providerConfig.providerType || providerConfig.provider_type || 'custom';
    this.displayName = providerConfig.displayName || providerConfig.display_name || this.providerKey;
    this.site = providerConfig.site || '';
    this.config = providerConfig.config || {};
  }

  getProviderType() {
    return this.providerType;
  }

  getSupportedCapabilities() {
    return {
      providerType: this.providerType,
      domains: {
        apm: false,
        infrastructure: false,
        database: false,
        runtime: false,
        traces: false,
      },
      supportsPercentileDistributions: false,
      supportsRunIdTagCorrelation: false,
      supportsTraceDeepLinks: false,
    };
  }

  async checkHealth() {
    throw new Error(`Provider '${this.providerType}' must implement checkHealth()`);
  }

  async discoverCapabilities(_mapping) {
    return this.getSupportedCapabilities();
  }

  async queryDomainMetrics(_domain, _context) {
    throw new Error(`Provider '${this.providerType}' must implement queryDomainMetrics()`);
  }

  async queryTraces(_context) {
    return {
      availability: AVAILABILITY_STATES.UNSUPPORTED,
      traces: [],
      errors: [],
    };
  }
}

module.exports = {
  TELEMETRY_DOMAINS,
  AVAILABILITY_STATES,
  CORRELATION_LEVELS,
  EVIDENCE_CLASSIFICATIONS,
  COLLECTION_STATUSES,
  CANONICAL_METRICS,
  BaseObservabilityProvider,
};
