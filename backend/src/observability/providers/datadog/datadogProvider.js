/**
 * PEDP P5 — Functional Datadog Observability Provider Adapter
 *
 * Implements the engine-independent BaseObservabilityProvider contract using
 * documented Datadog REST APIs:
 *   - GET  /api/v1/validate             (credential & site health check)
 *   - GET  /api/v1/query                (APM, Infrastructure, Database & Runtime timeseries)
 *   - POST /api/v2/spans/events/search  (Distributed traces retrieval)
 *
 * Handles missing metrics, partial provider failures, multi-host/multi-container
 * infrastructure mappings, target-DB-vs-PEDP-DB separation, and exact run-ID tag
 * correlation cleanly without inventing data.
 */

const {
  BaseObservabilityProvider,
  TELEMETRY_DOMAINS,
  AVAILABILITY_STATES,
  CANONICAL_METRICS,
} = require('../../observabilityProvider');
const { registerProviderFactory } = require('../../observabilityRegistry');
const { ALLOWED_DATADOG_SITES } = require('../../observabilityConfig');
const { normalizeMetricPoint, normalizeTraceSpan } = require('../../telemetryNormalizer');
const { classifyTraceCorrelation } = require('../../runCorrelationService');
const { DatadogHttpClient } = require('./datadogClient');
const { sanitizeObservabilityMessage } = require('../../observabilityErrors');

function buildTagSelector(tags = {}) {
  const parts = [];
  for (const [k, v] of Object.entries(tags)) {
    if (v === undefined || v === null || v === '') continue;
    parts.push(`${k}:${v}`);
  }
  return parts.length > 0 ? `{${parts.join(',')}}` : '{*}';
}

function buildDatadogMetricPlan(domain, mapping = {}, runId = null) {
  const service = mapping.providerService || 'pedp-billing-api';
  const env = mapping.providerEnv || 'performance-demo';
  const customTags = mapping.customTags || {};
  const overrides = mapping.customMetricQueries || {};
  const dbCfg = mapping.dbConfig || {};
  const rtCfg = mapping.runtimeConfig || {};
  const infraEntities = Array.isArray(mapping.infraEntities) ? mapping.infraEntities : [];

  const baseAppTags = {
    service,
    env,
    ...(mapping.providerAppTag ? { application: mapping.providerAppTag } : {}),
    ...customTags,
  };

  const withOverride = (canonicalName, defaultSpec) => {
    const ov = overrides[canonicalName];
    if (!ov) return defaultSpec;
    const agg = ov.aggregation || defaultSpec.agg;
    const metric = ov.metric || defaultSpec.metric;
    const mergedTags = { ...(defaultSpec.tags || {}), ...(ov.tags || {}) };
    return {
      ...defaultSpec,
      agg,
      metric,
      tags: mergedTags,
      query: `${agg}:${metric}${buildTagSelector(mergedTags)}${defaultSpec.groupBy ? ` by {${defaultSpec.groupBy}}` : ''}`,
    };
  };

  if (domain === TELEMETRY_DOMAINS.APM) {
    const sel = buildTagSelector(baseAppTags);
    return [
      withOverride('apm.request.throughput', {
        canonicalName: 'apm.request.throughput',
        agg: 'sum',
        metric: 'trace.http.request.hits',
        tags: baseAppTags,
        query: `sum:trace.http.request.hits${sel}.as_rate()`,
        sourceUnit: 'req/s',
      }),
      withOverride('apm.request.count', {
        canonicalName: 'apm.request.count',
        agg: 'sum',
        metric: 'trace.http.request.hits',
        tags: baseAppTags,
        query: `sum:trace.http.request.hits${sel}.as_count()`,
        sourceUnit: 'count',
      }),
      withOverride('apm.error.count', {
        canonicalName: 'apm.error.count',
        agg: 'sum',
        metric: 'trace.http.request.errors',
        tags: baseAppTags,
        query: `sum:trace.http.request.errors${sel}.as_count()`,
        sourceUnit: 'count',
      }),
      withOverride('apm.error.rate', {
        canonicalName: 'apm.error.rate',
        agg: 'avg',
        metric: 'trace.http.request.errors_pct',
        tags: baseAppTags,
        query: `100 * sum:trace.http.request.errors${sel}.as_count() / sum:trace.http.request.hits${sel}.as_count()`,
        sourceUnit: 'percent',
      }),
      withOverride('apm.latency.avg', {
        canonicalName: 'apm.latency.avg',
        agg: 'avg',
        metric: 'trace.http.request.duration',
        tags: baseAppTags,
        query: `avg:trace.http.request.duration${sel}`,
        sourceUnit: 's',
      }),
      withOverride('apm.latency.p50', {
        canonicalName: 'apm.latency.p50',
        agg: 'p50',
        metric: 'trace.http.request.duration',
        tags: baseAppTags,
        query: `p50:trace.http.request.duration${sel}`,
        sourceUnit: 's',
      }),
      withOverride('apm.latency.p90', {
        canonicalName: 'apm.latency.p90',
        agg: 'p90',
        metric: 'trace.http.request.duration',
        tags: baseAppTags,
        query: `p90:trace.http.request.duration${sel}`,
        sourceUnit: 's',
      }),
      withOverride('apm.latency.p95', {
        canonicalName: 'apm.latency.p95',
        agg: 'p95',
        metric: 'trace.http.request.duration',
        tags: baseAppTags,
        query: `p95:trace.http.request.duration${sel}`,
        sourceUnit: 's',
      }),
      withOverride('apm.latency.p99', {
        canonicalName: 'apm.latency.p99',
        agg: 'p99',
        metric: 'trace.http.request.duration',
        tags: baseAppTags,
        query: `p99:trace.http.request.duration${sel}`,
        sourceUnit: 's',
      }),
      withOverride('apm.endpoint.latency.p95', {
        canonicalName: 'apm.endpoint.latency.p95',
        agg: 'p95',
        metric: 'trace.http.request.duration',
        tags: baseAppTags,
        groupBy: 'resource_name',
        query: `p95:trace.http.request.duration${sel} by {resource_name}`,
        sourceUnit: 's',
      }),
      withOverride('apm.http.status.count', {
        canonicalName: 'apm.http.status.count',
        agg: 'sum',
        metric: 'trace.http.request.hits',
        tags: baseAppTags,
        groupBy: 'http.status_code',
        query: `sum:trace.http.request.hits${sel} by {http.status_code}.as_count()`,
        sourceUnit: 'count',
      }),
    ];
  }

  if (domain === TELEMETRY_DOMAINS.INFRASTRUCTURE) {
    // Support multiple infrastructure entities (hosts/containers/pods) per app/environment
    const hostEntities = infraEntities.filter((e) => e.type === 'host');
    const containerEntities = infraEntities.filter((e) => e.type === 'container' || e.type === 'pod');
    const infraTags = { env, ...customTags };
    if (hostEntities.length === 1) {
      infraTags[hostEntities[0].tagKey] = hostEntities[0].name;
    }
    const sel = buildTagSelector(infraTags);
    const groupHost = hostEntities.length > 1 ? 'host' : null;
    const byHost = groupHost ? ` by {${groupHost}}` : '';

    const containerTags = { env, ...customTags };
    if (containerEntities.length === 1) {
      containerTags[containerEntities[0].tagKey] = containerEntities[0].name;
    }
    const cSel = buildTagSelector(containerTags);
    const byContainer = containerEntities.length > 1 ? ' by {container_name}' : '';

    return [
      withOverride('infra.cpu.utilization', {
        canonicalName: 'infra.cpu.utilization',
        agg: 'avg',
        metric: 'system.cpu.user',
        tags: infraTags,
        query: `avg:system.cpu.user${sel}${byHost}`,
        sourceUnit: 'percent',
      }),
      withOverride('infra.cpu.saturation', {
        canonicalName: 'infra.cpu.saturation',
        agg: 'avg',
        metric: 'system.load.1',
        tags: infraTags,
        query: `avg:system.load.1${sel}${byHost}`,
        sourceUnit: 'load',
      }),
      withOverride('infra.memory.utilization', {
        canonicalName: 'infra.memory.utilization',
        agg: 'avg',
        metric: 'system.mem.pct_usable',
        tags: infraTags,
        query: `100 - (avg:system.mem.pct_usable${sel}${byHost} * 100)`,
        sourceUnit: 'percent',
      }),
      withOverride('infra.memory.available', {
        canonicalName: 'infra.memory.available',
        agg: 'avg',
        metric: 'system.mem.usable',
        tags: infraTags,
        query: `avg:system.mem.usable${sel}${byHost}`,
        sourceUnit: 'bytes',
      }),
      withOverride('infra.process.cpu', {
        canonicalName: 'infra.process.cpu',
        agg: 'avg',
        metric: 'process.stat.cpu.total_pct',
        tags: baseAppTags,
        query: `avg:process.stat.cpu.total_pct${buildTagSelector(baseAppTags)}`,
        sourceUnit: 'percent',
      }),
      withOverride('infra.process.memory', {
        canonicalName: 'infra.process.memory',
        agg: 'avg',
        metric: 'process.stat.mem.rss',
        tags: baseAppTags,
        query: `avg:process.stat.mem.rss${buildTagSelector(baseAppTags)}`,
        sourceUnit: 'bytes',
      }),
      withOverride('infra.network.ingress', {
        canonicalName: 'infra.network.ingress',
        agg: 'avg',
        metric: 'system.net.bytes_rcvd',
        tags: infraTags,
        query: `avg:system.net.bytes_rcvd${sel}${byHost}`,
        sourceUnit: 'bytes/s',
      }),
      withOverride('infra.network.egress', {
        canonicalName: 'infra.network.egress',
        agg: 'avg',
        metric: 'system.net.bytes_sent',
        tags: infraTags,
        query: `avg:system.net.bytes_sent${sel}${byHost}`,
        sourceUnit: 'bytes/s',
      }),
      withOverride('infra.network.packet_errors', {
        canonicalName: 'infra.network.packet_errors',
        agg: 'sum',
        metric: 'system.net.packets_in.error',
        tags: infraTags,
        query: `sum:system.net.packets_in.error${sel}${byHost}`,
        sourceUnit: 'count/s',
      }),
      withOverride('infra.disk.utilization', {
        canonicalName: 'infra.disk.utilization',
        agg: 'avg',
        metric: 'system.disk.in_use',
        tags: infraTags,
        query: `avg:system.disk.in_use${sel}${byHost}`,
        sourceUnit: 'ratio',
      }),
      withOverride('infra.disk.io', {
        canonicalName: 'infra.disk.io',
        agg: 'avg',
        metric: 'system.io.r_s',
        tags: infraTags,
        query: `avg:system.io.r_s${sel}${byHost} + avg:system.io.w_s${sel}${byHost}`,
        sourceUnit: 'ops/s',
      }),
      withOverride('infra.disk.latency', {
        canonicalName: 'infra.disk.latency',
        agg: 'avg',
        metric: 'system.io.await',
        tags: infraTags,
        query: `avg:system.io.await${sel}${byHost}`,
        sourceUnit: 'ms',
      }),
      withOverride('infra.container.cpu', {
        canonicalName: 'infra.container.cpu',
        agg: 'avg',
        metric: 'container.cpu.usage',
        tags: containerTags,
        query: `avg:container.cpu.usage${cSel}${byContainer}`,
        sourceUnit: 'percent',
      }),
      withOverride('infra.container.memory', {
        canonicalName: 'infra.container.memory',
        agg: 'avg',
        metric: 'container.memory.usage',
        tags: containerTags,
        query: `avg:container.memory.usage${cSel}${byContainer}`,
        sourceUnit: 'bytes',
      }),
      withOverride('infra.container.memory_limit', {
        canonicalName: 'infra.container.memory_limit',
        agg: 'avg',
        metric: 'container.memory.limit',
        tags: containerTags,
        query: `avg:container.memory.limit${cSel}${byContainer}`,
        sourceUnit: 'bytes',
      }),
      withOverride('infra.container.restarts', {
        canonicalName: 'infra.container.restarts',
        agg: 'sum',
        metric: 'container.restarts',
        tags: containerTags,
        query: `sum:container.restarts${cSel}${byContainer}`,
        sourceUnit: 'count',
      }),
    ];
  }

  if (domain === TELEMETRY_DOMAINS.DATABASE) {
    // Explicitly scope strictly to TARGET APPLICATION DATABASE (never PEDP's own DB)
    const dbTags = {
      env,
      ...(dbCfg.targetDbHost ? { host: dbCfg.targetDbHost } : {}),
      ...(dbCfg.targetDbInstance ? { dbinstanceidentifier: dbCfg.targetDbInstance } : {}),
      ...(dbCfg.targetDbName ? { db: dbCfg.targetDbName } : {}),
      ...customTags,
    };
    const sel = buildTagSelector(dbTags);
    return [
      withOverride('db.connections.active', {
        canonicalName: 'db.connections.active',
        agg: 'avg',
        metric: 'postgresql.connections',
        tags: dbTags,
        query: `avg:postgresql.connections${sel}`,
        sourceUnit: 'count',
      }),
      withOverride('db.connections.idle', {
        canonicalName: 'db.connections.idle',
        agg: 'avg',
        metric: 'postgresql.connections.idle',
        tags: dbTags,
        query: `avg:postgresql.connections.idle${sel}`,
        sourceUnit: 'count',
      }),
      withOverride('db.pool.utilization', {
        canonicalName: 'db.pool.utilization',
        agg: 'avg',
        metric: 'postgresql.percent_usage_connections',
        tags: dbTags,
        query: `avg:postgresql.percent_usage_connections${sel}`,
        sourceUnit: 'ratio',
      }),
      withOverride('db.pool.wait_time', {
        canonicalName: 'db.pool.wait_time',
        agg: 'avg',
        metric: 'postgresql.connections.wait_time',
        tags: dbTags,
        query: `avg:postgresql.connections.wait_time${sel}`,
        sourceUnit: 'ms',
      }),
      withOverride('db.query.latency', {
        canonicalName: 'db.query.latency',
        agg: 'avg',
        metric: 'postgresql.queries.time',
        tags: dbTags,
        query: `avg:postgresql.queries.time${sel}`,
        sourceUnit: 'ms',
      }),
      withOverride('db.query.slow_count', {
        canonicalName: 'db.query.slow_count',
        agg: 'sum',
        metric: 'postgresql.queries.slow',
        tags: dbTags,
        query: `sum:postgresql.queries.slow${sel}`,
        sourceUnit: 'count',
      }),
      withOverride('db.query.throughput', {
        canonicalName: 'db.query.throughput',
        agg: 'sum',
        metric: 'postgresql.queries.count',
        tags: dbTags,
        query: `sum:postgresql.queries.count${sel}.as_rate()`,
        sourceUnit: 'queries/s',
      }),
      withOverride('db.locks.waiting', {
        canonicalName: 'db.locks.waiting',
        agg: 'avg',
        metric: 'postgresql.locks',
        tags: dbTags,
        query: `avg:postgresql.locks${sel}`,
        sourceUnit: 'count',
      }),
      withOverride('db.deadlocks.count', {
        canonicalName: 'db.deadlocks.count',
        agg: 'sum',
        metric: 'postgresql.deadlocks',
        tags: dbTags,
        query: `sum:postgresql.deadlocks${sel}.as_count()`,
        sourceUnit: 'count',
      }),
      withOverride('db.cpu.utilization', {
        canonicalName: 'db.cpu.utilization',
        agg: 'avg',
        metric: 'system.cpu.user',
        tags: dbTags,
        query: `avg:system.cpu.user${sel}`,
        sourceUnit: 'percent',
      }),
      withOverride('db.memory.utilization', {
        canonicalName: 'db.memory.utilization',
        agg: 'avg',
        metric: 'system.mem.pct_usable',
        tags: dbTags,
        query: `100 - (avg:system.mem.pct_usable${sel} * 100)`,
        sourceUnit: 'percent',
      }),
    ];
  }

  if (domain === TELEMETRY_DOMAINS.RUNTIME) {
    const prefix = rtCfg.metricPrefix || 'runtime.node';
    const sel = buildTagSelector(baseAppTags);
    return [
      withOverride('runtime.event_loop.lag', {
        canonicalName: 'runtime.event_loop.lag',
        agg: 'avg',
        metric: `${prefix}.event_loop.delay.avg`,
        tags: baseAppTags,
        query: `avg:${prefix}.event_loop.delay.avg${sel}`,
        sourceUnit: 'ms',
      }),
      withOverride('runtime.memory.heap_used', {
        canonicalName: 'runtime.memory.heap_used',
        agg: 'avg',
        metric: `${prefix}.mem.heap_used`,
        tags: baseAppTags,
        query: `avg:${prefix}.mem.heap_used${sel}`,
        sourceUnit: 'bytes',
      }),
      withOverride('runtime.memory.heap_total', {
        canonicalName: 'runtime.memory.heap_total',
        agg: 'avg',
        metric: `${prefix}.mem.heap_total`,
        tags: baseAppTags,
        query: `avg:${prefix}.mem.heap_total${sel}`,
        sourceUnit: 'bytes',
      }),
      withOverride('runtime.memory.external', {
        canonicalName: 'runtime.memory.external',
        agg: 'avg',
        metric: `${prefix}.mem.external`,
        tags: baseAppTags,
        query: `avg:${prefix}.mem.external${sel}`,
        sourceUnit: 'bytes',
      }),
      withOverride('runtime.memory.rss', {
        canonicalName: 'runtime.memory.rss',
        agg: 'avg',
        metric: `${prefix}.mem.rss`,
        tags: baseAppTags,
        query: `avg:${prefix}.mem.rss${sel}`,
        sourceUnit: 'bytes',
      }),
      withOverride('runtime.gc.duration', {
        canonicalName: 'runtime.gc.duration',
        agg: 'avg',
        metric: `${prefix}.gc.pause`,
        tags: baseAppTags,
        query: `avg:${prefix}.gc.pause${sel}`,
        sourceUnit: 'ms',
      }),
      withOverride('runtime.gc.frequency', {
        canonicalName: 'runtime.gc.frequency',
        agg: 'sum',
        metric: `${prefix}.gc.count`,
        tags: baseAppTags,
        query: `sum:${prefix}.gc.count${sel}.as_rate()`,
        sourceUnit: 'count/s',
      }),
      withOverride('runtime.process.cpu', {
        canonicalName: 'runtime.process.cpu',
        agg: 'avg',
        metric: `${prefix}.cpu.total`,
        tags: baseAppTags,
        query: `avg:${prefix}.cpu.total${sel}`,
        sourceUnit: 'percent',
      }),
      withOverride('runtime.process.uptime', {
        canonicalName: 'runtime.process.uptime',
        agg: 'avg',
        metric: `${prefix}.process.uptime`,
        tags: baseAppTags,
        query: `avg:${prefix}.process.uptime${sel}`,
        sourceUnit: 's',
      }),
    ];
  }

  return [];
}

function parseTagSetToDimensions(tagSet = []) {
  const dims = {};
  for (const tag of tagSet || []) {
    const idx = String(tag).indexOf(':');
    if (idx > 0) {
      dims[String(tag).slice(0, idx)] = String(tag).slice(idx + 1);
    }
  }
  return dims;
}

class DatadogObservabilityProvider extends BaseObservabilityProvider {
  constructor(providerRecord, runtimeOptions = {}) {
    super(providerRecord);
    this.providerType = 'datadog';
    const creds = runtimeOptions.credentials || {};
    this.client =
      runtimeOptions.client ||
      new DatadogHttpClient({
        providerKey: this.providerKey,
        site: this.site || 'datadoghq.com',
        apiKey: creds.apiKey || '',
        appKey: creds.appKey || '',
        obsConfig: runtimeOptions.obsConfig,
        fetchImpl: runtimeOptions.fetchImpl,
        circuitBreaker: runtimeOptions.circuitBreaker,
      });
  }

  getSupportedCapabilities() {
    return {
      providerType: 'datadog',
      site: this.site,
      domains: {
        apm: true,
        infrastructure: true,
        database: true,
        runtime: true,
        traces: true,
      },
      supportsPercentileDistributions: true,
      supportsRunIdTagCorrelation: true,
      supportsTraceDeepLinks: true,
      supportedSites: Object.keys(ALLOWED_DATADOG_SITES),
    };
  }

  getCircuitStatus() {
    return this.client.getCircuitStatus();
  }

  async checkHealth() {
    const startMs = Date.now();
    try {
      const resp = await this.client.validateCredentials();
      const valid = Boolean(resp?.valid);
      return {
        healthy: valid,
        status: valid ? 'healthy' : 'unhealthy',
        latencyMs: Date.now() - startMs,
        site: this.site,
        checkedAtUtc: new Date().toISOString(),
        circuitBreaker: this.client.getCircuitStatus(),
        error: valid ? null : 'Datadog API key validation returned valid=false',
      };
    } catch (err) {
      return {
        healthy: false,
        status: err.code === 'PROVIDER_RATE_LIMIT' ? 'degraded' : 'unhealthy',
        latencyMs: Date.now() - startMs,
        site: this.site,
        checkedAtUtc: new Date().toISOString(),
        circuitBreaker: this.client.getCircuitStatus(),
        error: sanitizeObservabilityMessage(err.message),
        errorCode: err.code || 'PROVIDER_HEALTH_FAILED',
      };
    }
  }

  async discoverCapabilities(mapping = null) {
    const health = await this.checkHealth();
    const base = this.getSupportedCapabilities();
    if (!health.healthy) {
      return {
        ...base,
        health,
        domainAvailability: {
          apm: AVAILABILITY_STATES.UNAVAILABLE,
          infrastructure: AVAILABILITY_STATES.UNAVAILABLE,
          database: AVAILABILITY_STATES.UNAVAILABLE,
          runtime: AVAILABILITY_STATES.UNAVAILABLE,
          traces: AVAILABILITY_STATES.UNAVAILABLE,
        },
      };
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const probeFrom = nowSec - 300;
    const domainAvailability = {};

    for (const domain of [
      TELEMETRY_DOMAINS.APM,
      TELEMETRY_DOMAINS.INFRASTRUCTURE,
      TELEMETRY_DOMAINS.DATABASE,
      TELEMETRY_DOMAINS.RUNTIME,
    ]) {
      const plan = buildDatadogMetricPlan(domain, mapping || {});
      const first = plan[0];
      if (!first) {
        domainAvailability[domain] = AVAILABILITY_STATES.UNSUPPORTED;
        continue;
      }
      try {
        const res = await this.client.queryTimeseriesV1(first.query, probeFrom, nowSec);
        const hasSeries = Array.isArray(res?.series) && res.series.some((s) => Array.isArray(s.pointlist) && s.pointlist.length > 0);
        domainAvailability[domain] = hasSeries
          ? AVAILABILITY_STATES.AVAILABLE
          : AVAILABILITY_STATES.UNAVAILABLE;
      } catch (_) {
        domainAvailability[domain] = AVAILABILITY_STATES.UNAVAILABLE;
      }
    }
    domainAvailability.traces = AVAILABILITY_STATES.AVAILABLE;

    return {
      ...base,
      health,
      domainAvailability,
    };
  }

  async queryDomainMetrics(domain, { mapping = {}, fromMs, toMs, runId = null, concurrency = 4 } = {}) {
    const plan = buildDatadogMetricPlan(domain, mapping, runId);
    const fromSec = Math.floor(fromMs / 1000);
    const toSec = Math.ceil(toMs / 1000);

    const points = [];
    const errors = [];
    let succeededCount = 0;
    let metricsWithDataCount = 0;
    let matchedRunIdTag = false;

    // Execute with bounded concurrency to protect provider rate limits
    const queue = [...plan];
    const workers = Array.from({ length: Math.min(concurrency, Math.max(1, queue.length)) }, async () => {
      while (queue.length > 0) {
        const item = queue.shift();
        if (!item) break;
        try {
          const resp = await this.client.queryTimeseriesV1(item.query, fromSec, toSec);
          succeededCount += 1;
          const seriesList = Array.isArray(resp?.series) ? resp.series : [];
          let itemHadPoints = false;

          for (const series of seriesList) {
            const dims = {
              ...parseTagSetToDimensions(series.tag_set),
              ...(domain === TELEMETRY_DOMAINS.DATABASE ? { database_role: 'target_application_database' } : {}),
            };
            if (runId && (dims.pedp_run_id === runId || dims['pedp.test_run_id'] === runId)) {
              matchedRunIdTag = true;
            }
            const unitName =
              series.unit?.[0]?.short_name ||
              series.unit?.[0]?.name ||
              item.sourceUnit ||
              CANONICAL_METRICS[item.canonicalName]?.unit;

            const pointlist = Array.isArray(series.pointlist) ? series.pointlist : [];
            for (const pair of pointlist) {
              if (!Array.isArray(pair) || pair.length < 2) continue;
              const [ts, rawVal] = pair;
              const normalized = normalizeMetricPoint({
                domain,
                metricName: item.canonicalName,
                sourceUnit: unitName,
                timestamp: ts,
                value: rawVal,
                dimensions: dims,
              });
              if (normalized) {
                points.push(normalized);
                if (normalized.value !== null) itemHadPoints = true;
              }
            }
          }
          if (itemHadPoints) metricsWithDataCount += 1;
        } catch (err) {
          errors.push({
            domain,
            metricName: item.canonicalName,
            code: err.code || 'QUERY_FAILED',
            message: sanitizeObservabilityMessage(err.message),
          });
          // Short-circuit remaining queries in this domain if auth failed or circuit opened
          if (err.code === 'PROVIDER_AUTH_ERROR' || err.code === 'PROVIDER_CIRCUIT_OPEN') {
            queue.length = 0;
            break;
          }
        }
      }
    });

    await Promise.all(workers);

    let availability = AVAILABILITY_STATES.UNAVAILABLE;
    if (metricsWithDataCount > 0 && errors.length === 0) {
      availability = AVAILABILITY_STATES.AVAILABLE;
    } else if (metricsWithDataCount > 0 && errors.length > 0) {
      availability = AVAILABILITY_STATES.PARTIAL;
    } else if (succeededCount > 0 && metricsWithDataCount === 0) {
      availability = AVAILABILITY_STATES.UNAVAILABLE;
    }

    return {
      domain,
      availability,
      metrics: points,
      metricsWithDataCount,
      plannedMetricsCount: plan.length,
      matchedRunIdTag,
      errors,
    };
  }

  async queryTraces({
    mapping = {},
    fromIso,
    toIso,
    runId = null,
    executionWindows = null,
    errorOnly = false,
    operation = null,
    limit = 50,
  } = {}) {
    const clauses = [];
    if (mapping.providerService) clauses.push(`service:${mapping.providerService}`);
    if (mapping.providerEnv) clauses.push(`env:${mapping.providerEnv}`);
    if (errorOnly) clauses.push('status:error');
    if (operation && /^[a-zA-Z0-9_./:-]{1,120}$/.test(String(operation))) {
      clauses.push(`operation_name:${operation}`);
    }
    const filterQuery = clauses.length > 0 ? clauses.join(' ') : '*';

    try {
      const resp = await this.client.searchSpansV2({
        filterQuery,
        fromIso,
        toIso,
        limit,
      });
      const rawItems = Array.isArray(resp?.data) ? resp.data : [];
      let matchedRunIdTag = false;
      const traces = [];

      for (const item of rawItems) {
        const attrs = item?.attributes || {};
        const custom = attrs.custom || {};
        const flatAttrs = {
          service: attrs.service,
          env: attrs.env,
          'http.method': custom?.http?.method || attrs['http.method'],
          'http.status_code': custom?.http?.status_code || attrs['http.status_code'],
          'http.route': custom?.http?.route || attrs['http.route'],
          'error.type': custom?.error?.type,
          'error.message': custom?.error?.message,
          'db.system': custom?.db?.system,
          'db.name': custom?.db?.name,
          'db.operation': custom?.db?.operation,
          'pedp.test_run_id': custom?.pedp?.test_run_id || attrs['pedp.test_run_id'],
          pedp_run_id: custom?.pedp_run_id || attrs.pedp_run_id,
          'pedp.scenario': custom?.pedp?.scenario,
        };

        const traceId = attrs.trace_id || item.id;
        const spanId = attrs.span_id || item.id;
        const deepLink = traceId
          ? `${this.client.appBaseUrl}/apm/traces?query=${encodeURIComponent(`trace_id:${traceId}`)}`
          : null;

        const prelimSpan = normalizeTraceSpan(
          {
            traceId,
            spanId,
            parentSpanId: attrs.parent_id || null,
            serviceName: attrs.service || mapping.providerService || 'unknown',
            operationName: attrs.operation_name || attrs.type || 'http.request',
            resourceName: attrs.resource_name || null,
            startTimestampUtc: attrs.start_timestamp || attrs.timestamp,
            duration: attrs.duration,
            durationUnit: attrs.duration_ms !== undefined ? 'ms' : 'ns',
            durationMs: attrs.duration_ms,
            status: attrs.status || 'ok',
            isError: attrs.status === 'error',
            attributes: flatAttrs,
          },
          { providerUrl: deepLink }
        );

        if (!prelimSpan) continue;
        prelimSpan.correlationLevel = classifyTraceCorrelation(prelimSpan, {
          runId,
          mapping,
          executionWindows,
        });
        if (prelimSpan.correlationLevel === 'exact') {
          matchedRunIdTag = true;
        }
        traces.push(prelimSpan);
      }

      return {
        availability: traces.length > 0 ? AVAILABILITY_STATES.AVAILABLE : AVAILABILITY_STATES.UNAVAILABLE,
        traces,
        matchedRunIdTag,
        errors: [],
      };
    } catch (err) {
      return {
        availability: AVAILABILITY_STATES.UNAVAILABLE,
        traces: [],
        matchedRunIdTag: false,
        errors: [
          {
            domain: 'traces',
            code: err.code || 'TRACE_QUERY_FAILED',
            message: sanitizeObservabilityMessage(err.message),
          },
        ],
      };
    }
  }
}

// Register Datadog provider factory in the extensible registry
registerProviderFactory(
  'datadog',
  (providerRecord, runtimeOptions) => new DatadogObservabilityProvider(providerRecord, runtimeOptions),
  {
    displayName: 'Datadog APM & Infrastructure',
    supportedSites: Object.keys(ALLOWED_DATADOG_SITES),
    capabilities: {
      apm: true,
      infrastructure: true,
      database: true,
      runtime: true,
      traces: true,
    },
    implemented: true,
  }
);

module.exports = {
  DatadogObservabilityProvider,
  buildDatadogMetricPlan,
  buildTagSelector,
};
