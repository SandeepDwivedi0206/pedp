/**
 * PEDP Data Retention & Artifact Lifecycle Service (P3)
 *
 * Separates database metadata retention from disk artifact cleanup.
 *
 * Hard Safety Rules:
 *   1. NEVER delete artifacts or DB records for active runs (QUEUED/STARTING/RUNNING/STOPPING).
 *   2. NEVER delete artifacts or DB records referenced by retained baselines unless
 *      explicitly opted in (`includeBaselineReferenced: true`).
 *   3. NEVER silently delete `perf_audit_events` (requires explicit `allowAuditPurge: true`
 *      and transactional GUC `SET LOCAL pedp.allow_audit_retention_delete = 'on'`).
 *   4. Log and durably audit every cleanup operation.
 */

const fs = require('fs');
const path = require('path');
const config = require('../config/env');
const db = require('../db/pool');
const { recordAuditEventAsync } = require('./auditRepository');

function getRetentionConfig(overrides = {}) {
  return {
    completedMetadataDays: Number(
      overrides.completedMetadataDays ?? process.env.PEDP_RETENTION_COMPLETED_DAYS ?? 90
    ),
    failedCancelledMetadataDays: Number(
      overrides.failedCancelledMetadataDays ?? process.env.PEDP_RETENTION_FAILED_DAYS ?? 30
    ),
    artifactDays: Number(
      overrides.artifactDays ?? process.env.PEDP_RETENTION_ARTIFACTS_DAYS ?? 30
    ),
    auditDays: Number(
      overrides.auditDays ?? process.env.PEDP_RETENTION_AUDIT_DAYS ?? 365
    ),
    telemetryMetricsDays: Number(
      overrides.telemetryMetricsDays ??
        process.env.PEDP_OBS_METRICS_RETENTION_DAYS ??
        config.observability?.metricsRetentionDays ??
        90
    ),
    telemetryTracesDays: Number(
      overrides.telemetryTracesDays ??
        process.env.PEDP_OBS_TRACES_RETENTION_DAYS ??
        config.observability?.tracesRetentionDays ??
        14
    ),
    analysisRetentionDays: Number(
      overrides.analysisRetentionDays ??
        process.env.PEDP_INTEL_RETENTION_DAYS ??
        config.intelligence?.retentionDays ??
        90
    ),
    aiContextRetentionDays: Number(
      overrides.aiContextRetentionDays ??
        process.env.PEDP_INTEL_AI_CONTEXT_RETENTION_DAYS ??
        config.intelligence?.aiContextRetentionDays ??
        30
    ),
    includeBaselineReferenced: Boolean(overrides.includeBaselineReferenced),
    allowAuditPurge: Boolean(overrides.allowAuditPurge),
    dryRun: Boolean(overrides.dryRun),
  };
}

function removeRunArtifactFiles(runDir) {
  const removed = [];
  if (!runDir || !fs.existsSync(runDir)) return removed;

  const targets = ['results.jtl', 'jmeter.log', 'html-report'];
  for (const name of targets) {
    const p = path.join(runDir, name);
    if (fs.existsSync(p)) {
      fs.rmSync(p, { recursive: true, force: true });
      removed.push(name);
    }
  }

  for (const file of fs.readdirSync(runDir)) {
    if (file.startsWith('.pedp-')) {
      fs.rmSync(path.join(runDir, file), { recursive: true, force: true });
      removed.push(file);
    }
  }

  return removed;
}

async function runRetentionCleanup({
  pool = null,
  resultsDir = process.env.JMETER_RESULTS_DIR || config.jmeter.resultsDir,
  actor = 'system-retention',
  overrides = {},
  now = new Date(),
  logger = console,
} = {}) {
  const policy = getRetentionConfig(overrides);
  const queryFn = pool ? pool.query.bind(pool) : db.query;

  const summary = {
    executedAt: now.toISOString(),
    dryRun: policy.dryRun,
    policy,
    protectedActiveRunIds: [],
    protectedBaselineRunIds: [],
    artifactsPurged: [],
    tempFilesPurged: [],
    runMetadataPurged: [],
    telemetrySnapshotsPurged: 0,
    telemetryTracesPurged: 0,
    analysisRunsPurged: 0,
    aiContextsSanitizedPurged: 0,
    auditEventsPurged: 0,
  };

  // Identify protected active runs and baseline-referenced runs
  const activeRes = await queryFn(
    `SELECT run_id FROM perf_runs WHERE status IN ('QUEUED', 'STARTING', 'RUNNING', 'STOPPING')`
  );
  const activeIds = new Set(activeRes.rows.map((r) => r.run_id));
  summary.protectedActiveRunIds = Array.from(activeIds);

  const baselineRes = await queryFn(`SELECT DISTINCT run_id FROM perf_baselines`);
  const baselineIds = new Set(baselineRes.rows.map((r) => r.run_id));
  summary.protectedBaselineRunIds = Array.from(baselineIds);

  // P4.2: Protect datasets referenced by active or retained runs from cleanup
  const referencedDatasetsRes = await queryFn(
    `SELECT DISTINCT dataset_id FROM perf_runs WHERE dataset_id IS NOT NULL`
  ).catch(() => ({ rows: [] }));
  summary.protectedDatasetIds = referencedDatasetsRes.rows.map((r) => Number(r.dataset_id));

  // 1. Purge expired disk artifacts (JTL, HTML reports, temp JMX/properties/PID files)
  //    independently of database metadata retention.
  const artifactCutoff = new Date(now.getTime() - policy.artifactDays * 86400 * 1000).toISOString();
  const artifactCandidatesRes = await queryFn(
    `SELECT run_id, status FROM perf_runs
     WHERE status IN ('COMPLETED', 'FAILED', 'CANCELLED')
       AND artifacts_purged_at IS NULL
       AND COALESCE(completed_at, created_at) < $1::timestamptz`,
    [artifactCutoff]
  );

  for (const row of artifactCandidatesRes.rows) {
    if (activeIds.has(row.run_id)) continue;
    if (!policy.includeBaselineReferenced && baselineIds.has(row.run_id)) continue;

    const runDir = path.join(resultsDir, row.run_id);
    if (!policy.dryRun) {
      const removed = removeRunArtifactFiles(runDir);
      await queryFn(
        `UPDATE perf_runs
         SET artifacts_purged_at = NOW(),
             has_html_report = FALSE,
             artifacts_json = '{"purged":true}'::jsonb
         WHERE run_id = $1`,
        [row.run_id]
      );
      summary.artifactsPurged.push({ runId: row.run_id, removed });
    } else {
      summary.artifactsPurged.push({ runId: row.run_id, dryRun: true });
    }
  }

  // 2. Clean up lingering temporary .pedp-* files for terminal runs only (never active runs)
  if (resultsDir && fs.existsSync(resultsDir)) {
    for (const entry of fs.readdirSync(resultsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (activeIds.has(entry.name)) continue;
      const runDir = path.join(resultsDir, entry.name);
      for (const file of fs.readdirSync(runDir)) {
        if (!file.startsWith('.pedp-')) continue;
        if (!policy.dryRun) {
          fs.rmSync(path.join(runDir, file), { force: true });
        }
        summary.tempFilesPurged.push({ runId: entry.name, file });
      }
    }
  }

  // 3. Purge expired database run metadata (separately for COMPLETED vs FAILED/CANCELLED)
  const completedCutoff = new Date(
    now.getTime() - policy.completedMetadataDays * 86400 * 1000
  ).toISOString();
  const failedCutoff = new Date(
    now.getTime() - policy.failedCancelledMetadataDays * 86400 * 1000
  ).toISOString();

  const metaCandidatesRes = await queryFn(
    `SELECT run_id, status FROM perf_runs
     WHERE (status = 'COMPLETED' AND COALESCE(completed_at, created_at) < $1::timestamptz)
        OR (status IN ('FAILED', 'CANCELLED') AND COALESCE(completed_at, created_at) < $2::timestamptz)`,
    [completedCutoff, failedCutoff]
  );

  for (const row of metaCandidatesRes.rows) {
    if (activeIds.has(row.run_id)) continue;
    // Never delete baseline-referenced runs (also enforced by FK ON DELETE RESTRICT)
    if (baselineIds.has(row.run_id)) continue;

    if (!policy.dryRun) {
      await queryFn(`DELETE FROM perf_runs WHERE run_id = $1`, [row.run_id]);
    }
    summary.runMetadataPurged.push({ runId: row.run_id, status: row.status });
  }

  // 3b. P5 Telemetry Traces & Snapshots Retention (protects active & baseline-referenced runs)
  const protectedRunIds = Array.from(new Set([...activeIds, ...(policy.includeBaselineReferenced ? [] : baselineIds)]));
  if (Number.isFinite(policy.telemetryTracesDays) && policy.telemetryTracesDays > 0) {
    const tracesCutoff = new Date(
      now.getTime() - policy.telemetryTracesDays * 86400 * 1000
    ).toISOString();
    try {
      if (!policy.dryRun) {
        const delTraces = await queryFn(
          protectedRunIds.length > 0
            ? `DELETE FROM perf_telemetry_traces WHERE created_at < $1::timestamptz AND NOT (run_id = ANY($2::text[]))`
            : `DELETE FROM perf_telemetry_traces WHERE created_at < $1::timestamptz`,
          protectedRunIds.length > 0 ? [tracesCutoff, protectedRunIds] : [tracesCutoff]
        );
        summary.telemetryTracesPurged = delTraces.rowCount || 0;
      } else {
        const cntTraces = await queryFn(
          protectedRunIds.length > 0
            ? `SELECT COUNT(*)::int AS cnt FROM perf_telemetry_traces WHERE created_at < $1::timestamptz AND NOT (run_id = ANY($2::text[]))`
            : `SELECT COUNT(*)::int AS cnt FROM perf_telemetry_traces WHERE created_at < $1::timestamptz`,
          protectedRunIds.length > 0 ? [tracesCutoff, protectedRunIds] : [tracesCutoff]
        );
        summary.telemetryTracesPurged = cntTraces.rows[0]?.cnt || 0;
      }
    } catch (err) {
      if (err.code !== '42P01') throw err;
    }
  }

  if (Number.isFinite(policy.telemetryMetricsDays) && policy.telemetryMetricsDays > 0) {
    const metricsCutoff = new Date(
      now.getTime() - policy.telemetryMetricsDays * 86400 * 1000
    ).toISOString();
    try {
      if (!policy.dryRun) {
        const delSnaps = await queryFn(
          protectedRunIds.length > 0
            ? `DELETE FROM perf_telemetry_snapshots WHERE created_at < $1::timestamptz AND NOT (run_id = ANY($2::text[]))`
            : `DELETE FROM perf_telemetry_snapshots WHERE created_at < $1::timestamptz`,
          protectedRunIds.length > 0 ? [metricsCutoff, protectedRunIds] : [metricsCutoff]
        );
        summary.telemetrySnapshotsPurged = delSnaps.rowCount || 0;
      } else {
        const cntSnaps = await queryFn(
          protectedRunIds.length > 0
            ? `SELECT COUNT(*)::int AS cnt FROM perf_telemetry_snapshots WHERE created_at < $1::timestamptz AND NOT (run_id = ANY($2::text[]))`
            : `SELECT COUNT(*)::int AS cnt FROM perf_telemetry_snapshots WHERE created_at < $1::timestamptz`,
          protectedRunIds.length > 0 ? [metricsCutoff, protectedRunIds] : [metricsCutoff]
        );
        summary.telemetrySnapshotsPurged = cntSnaps.rows[0]?.cnt || 0;
      }
    } catch (err) {
      if (err.code !== '42P01') throw err;
    }
  }

  // 3c. P6 Performance Intelligence Retention (protects active & baseline-referenced runs)
  if (Number.isFinite(policy.aiContextRetentionDays) && policy.aiContextRetentionDays > 0) {
    const aiCutoff = new Date(
      now.getTime() - policy.aiContextRetentionDays * 86400 * 1000
    ).toISOString();
    try {
      if (!policy.dryRun) {
        const scrubAi = await queryFn(
          protectedRunIds.length > 0
            ? `UPDATE perf_analysis_runs SET sanitized_context_json = '{}'::jsonb, updated_at = NOW()
               WHERE created_at < $1::timestamptz AND sanitized_context_json <> '{}'::jsonb
                 AND NOT (run_id = ANY($2::text[]))`
            : `UPDATE perf_analysis_runs SET sanitized_context_json = '{}'::jsonb, updated_at = NOW()
               WHERE created_at < $1::timestamptz AND sanitized_context_json <> '{}'::jsonb`,
          protectedRunIds.length > 0 ? [aiCutoff, protectedRunIds] : [aiCutoff]
        );
        summary.aiContextsSanitizedPurged = scrubAi.rowCount || 0;
      }
    } catch (err) {
      if (err.code !== '42P01') throw err;
    }
  }

  if (Number.isFinite(policy.analysisRetentionDays) && policy.analysisRetentionDays > 0) {
    const analysisCutoff = new Date(
      now.getTime() - policy.analysisRetentionDays * 86400 * 1000
    ).toISOString();
    try {
      if (!policy.dryRun) {
        const delAnalysis = await queryFn(
          protectedRunIds.length > 0
            ? `DELETE FROM perf_analysis_runs
               WHERE created_at < $1::timestamptz
                 AND status IN ('COMPLETED', 'PARTIAL', 'FAILED')
                 AND NOT (run_id = ANY($2::text[]))`
            : `DELETE FROM perf_analysis_runs
               WHERE created_at < $1::timestamptz
                 AND status IN ('COMPLETED', 'PARTIAL', 'FAILED')`,
          protectedRunIds.length > 0 ? [analysisCutoff, protectedRunIds] : [analysisCutoff]
        );
        summary.analysisRunsPurged = delAnalysis.rowCount || 0;
      } else {
        const cntAnalysis = await queryFn(
          protectedRunIds.length > 0
            ? `SELECT COUNT(*)::int AS cnt FROM perf_analysis_runs
               WHERE created_at < $1::timestamptz
                 AND status IN ('COMPLETED', 'PARTIAL', 'FAILED')
                 AND NOT (run_id = ANY($2::text[]))`
            : `SELECT COUNT(*)::int AS cnt FROM perf_analysis_runs
               WHERE created_at < $1::timestamptz
                 AND status IN ('COMPLETED', 'PARTIAL', 'FAILED')`,
          protectedRunIds.length > 0 ? [analysisCutoff, protectedRunIds] : [analysisCutoff]
        );
        summary.analysisRunsPurged = cntAnalysis.rows[0]?.cnt || 0;
      }
    } catch (err) {
      if (err.code !== '42P01') throw err;
    }
  }

  // 4. Optional explicit audit purge (NEVER silent — requires allowAuditPurge: true)
  if (policy.allowAuditPurge && Number.isFinite(policy.auditDays) && policy.auditDays > 0) {
    const auditCutoff = new Date(now.getTime() - policy.auditDays * 86400 * 1000).toISOString();
    if (!policy.dryRun) {
      const client = await (pool || db.getPool()).connect();
      try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL pedp.allow_audit_retention_delete = 'on'`);
        const delRes = await client.query(
          `DELETE FROM perf_audit_events WHERE created_at < $1::timestamptz`,
          [auditCutoff]
        );
        await client.query('COMMIT');
        summary.auditEventsPurged = delRes.rowCount || 0;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    } else {
      const cntRes = await queryFn(
        `SELECT COUNT(*)::int AS cnt FROM perf_audit_events WHERE created_at < $1::timestamptz`,
        [auditCutoff]
      );
      summary.auditEventsPurged = cntRes.rows[0]?.cnt || 0;
    }
  }

  // Record explicit audit trail for every cleanup run
  if (!policy.dryRun) {
    await recordAuditEventAsync({
      action: 'RETENTION_CLEANUP',
      actor,
      entityType: 'retention_policy',
      entityId: 'platform',
      outcome: 'completed',
      metadata: {
        artifactsPurgedCount: summary.artifactsPurged.length,
        tempFilesPurgedCount: summary.tempFilesPurged.length,
        runMetadataPurgedCount: summary.runMetadataPurged.length,
        auditEventsPurged: summary.auditEventsPurged,
        protectedActiveCount: summary.protectedActiveRunIds.length,
        protectedBaselineCount: summary.protectedBaselineRunIds.length,
      },
      pool,
    });
  }

  logger.info?.(
    `[pedp-retention] Cleanup complete (dryRun=${policy.dryRun}): artifacts=${summary.artifactsPurged.length}, tempFiles=${summary.tempFilesPurged.length}, runMetadata=${summary.runMetadataPurged.length}, auditEvents=${summary.auditEventsPurged}`
  );

  return summary;
}

module.exports = {
  getRetentionConfig,
  runRetentionCleanup,
};
