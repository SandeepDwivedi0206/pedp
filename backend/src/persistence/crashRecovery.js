/**
 * PEDP Startup Crash Recovery & Orphan Process Reconciliation (P3)
 *
 * Critical Safety Invariant:
 *   NEVER automatically restart a performance load test after a backend crash
 *   unless the previous execution is conclusively known NOT to have started
 *   (`execution_started = FALSE`). Any run with ambiguous or active execution
 *   state is safely reconciled, cleaned up, and marked FAILED with full diagnostic
 *   evidence, requiring explicit operator action to re-run.
 *
 * PID Reuse Protection:
 *   Never relies solely on `process.kill(pid, 0)`. Verifies OS process command-line
 *   identity against the persisted `runId` / `processFingerprint` / JMeter markers
 *   before sending any termination signal.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const config = require('../config/env');
const { detectOrphanedProcesses } = require('../execution/jmeterAdapter');
const runQueueRepository = require('./runQueueRepository');
const { recordAuditEventAsync } = require('./auditRepository');

// eslint-disable-next-line import/no-dynamic-require, global-require
const { parseJtlFile } = require(path.join(config.jmeter.analysisDir, 'jtlNormalizer'));

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

/**
 * Reads the live command line of an OS process to protect against PID reuse.
 * Returns null if the process does not exist or cannot be inspected.
 */
function defaultInspectProcessCommandLine(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'linux') {
      const procPath = `/proc/${pid}/cmdline`;
      if (!fs.existsSync(procPath)) return null;
      return fs.readFileSync(procPath, 'utf8').replace(/\0/g, ' ').trim();
    }
    if (process.platform === 'win32') {
      const res = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue).CommandLine`,
        ],
        { encoding: 'utf8', timeout: 4000, windowsHide: true }
      );
      const out = String(res.stdout || '').trim();
      return out || null;
    }
    // macOS / BSD fallback via ps
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'args='], {
      encoding: 'utf8',
      timeout: 3000,
    });
    return String(out || '').trim() || null;
  } catch (_) {
    return null;
  }
}

/**
 * Verifies whether a live OS PID genuinely belongs to the specific PEDP JMeter run
 * (defending against OS PID reuse after a crash).
 */
function verifyProcessOwnership({
  pid,
  runId,
  processFingerprint = null,
  isPidAlive = defaultIsPidAlive,
  inspectProcessCommandLine = defaultInspectProcessCommandLine,
}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { alive: false, verifiedOwner: false, pidReused: false, commandLine: null };
  }
  const alive = isPidAlive(pid);
  if (!alive) {
    return { alive: false, verifiedOwner: false, pidReused: false, commandLine: null };
  }

  const commandLine = inspectProcessCommandLine(pid);
  if (!commandLine) {
    // Alive but cmdline unreadable -> treat as unverified (never blindly kill!)
    return { alive: true, verifiedOwner: false, pidReused: false, commandLine: null };
  }

  const lower = commandLine.toLowerCase();
  const matchesRunToken =
    (runId && commandLine.includes(runId)) ||
    (processFingerprint && commandLine.includes(processFingerprint));
  const looksLikeJMeter =
    lower.includes('jmeter') || lower.includes('apachejmeter.jar') || lower.includes('run-test.sh');

  if (matchesRunToken && looksLikeJMeter) {
    return { alive: true, verifiedOwner: true, pidReused: false, commandLine };
  }

  return { alive: true, verifiedOwner: false, pidReused: true, commandLine };
}

function defaultTerminateVerifiedPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        timeout: 5000,
      });
      return true;
    }
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (_) {
      process.kill(pid, 'SIGKILL');
    }
    return true;
  } catch (_) {
    return false;
  }
}

function cleanupStaleRunTempArtifacts(runDir) {
  const removed = [];
  if (!runDir || !fs.existsSync(runDir)) return removed;
  try {
    const files = fs.readdirSync(runDir);
    for (const file of files) {
      if (file.startsWith('.pedp-')) {
        const fullPath = path.join(runDir, file);
        try {
          fs.unlinkSync(fullPath);
          removed.push(file);
        } catch (_) {
          // Ignore already removed
        }
      }
    }
  } catch (_) {
    // Ignore unreadable directory
  }
  return removed;
}

function inspectPartialRunArtifacts(runDir, runId) {
  const jtlPath = path.join(runDir, 'results.jtl');
  const htmlIndex = path.join(runDir, 'html-report', 'index.html');
  const statsJson = path.join(runDir, 'html-report', 'statistics.json');
  const logPath = path.join(runDir, 'jmeter.log');

  const hasJtl = fs.existsSync(jtlPath);
  const hasHtml = fs.existsSync(htmlIndex);
  const hasStats = fs.existsSync(statsJson);
  const hasLog = fs.existsSync(logPath);

  let parsedJtl = null;
  if (hasJtl) {
    try {
      parsedJtl = parseJtlFile(jtlPath, { expectedRunId: runId });
    } catch (_) {
      parsedJtl = null;
    }
  }

  return {
    hasJtl,
    hasHtml,
    hasStats,
    hasLog,
    summary: parsedJtl?.valid ? parsedJtl.summary : null,
    dataQuality: parsedJtl?.dataQuality
      ? { ...parsedJtl.dataQuality, partial: true }
      : hasJtl
        ? { partial: true }
        : null,
    artifacts: {
      jtl: hasJtl ? 'results.jtl' : null,
      htmlReport: hasHtml ? 'html-report/index.html' : null,
      statisticsJson: hasStats ? 'html-report/statistics.json' : null,
      log: hasLog ? 'jmeter.log' : null,
    },
  };
}

/**
 * Reconciles interrupted runs, orphaned JMeter JVMs, stale temp secrets/PID markers,
 * and expired queue leases at backend startup.
 */
async function reconcileOnStartup({
  pool = null,
  resultsDir = process.env.JMETER_RESULTS_DIR || config.jmeter.resultsDir,
  isPidAlive = defaultIsPidAlive,
  inspectProcessCommandLine = defaultInspectProcessCommandLine,
  terminatePid = defaultTerminateVerifiedPid,
  now = new Date(),
  logger = console,
} = {}) {
  const report = {
    startedAt: now.toISOString(),
    requeuedPreLaunch: [],
    reconciledFailed: [],
    orphansTerminated: [],
    pidReuseDetected: [],
    staleTempFilesRemoved: 0,
    eligibleQueuedRuns: [],
  };

  // 1. Release expired leases first (re-queues ONLY pre-launch runs with execution_started=FALSE & retries left)
  const leaseResult = await runQueueRepository.releaseExpiredLeases({ now, pool });
  report.requeuedPreLaunch.push(...leaseResult.requeued);

  // 2. Load all active / queued / expired runs from PostgreSQL
  const activeRows = await runQueueRepository.getActiveAndQueuedRuns({ pool });
  const seenRunIds = new Set();

  for (const row of activeRows) {
    seenRunIds.add(row.run_id);
    const runDir = path.join(resultsDir, row.run_id);

    // Purely QUEUED runs that never started stay queued and eligible for FIFO resumption
    if (row.status === 'QUEUED' && row.queue_status === 'QUEUED' && !row.execution_started) {
      report.eligibleQueuedRuns.push(row.run_id);
      continue;
    }

    // Check PID marker on disk if DB PID was not yet recorded
    let pid = row.process_pid;
    let fingerprint = row.process_fingerprint || row.run_id;
    const markerPath = path.join(runDir, `.pedp-pid-${row.run_id}.json`);
    if (!pid && fs.existsSync(markerPath)) {
      try {
        const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
        pid = marker.pid ?? null;
        fingerprint = marker.processFingerprint || fingerprint;
      } catch (_) {
        // Ignore malformed marker
      }
    }

    const ownership = verifyProcessOwnership({
      pid,
      runId: row.run_id,
      processFingerprint: fingerprint,
      isPidAlive,
      inspectProcessCommandLine,
    });

    if (ownership.pidReused) {
      report.pidReuseDetected.push({
        runId: row.run_id,
        pid,
        observedCommandLine: ownership.commandLine?.slice(0, 120) || null,
      });
    }

    // Terminate ONLY if ownership is positively verified
    let terminatedOrphan = false;
    if (ownership.alive && ownership.verifiedOwner) {
      terminatedOrphan = Boolean(terminatePid(pid));
      report.orphansTerminated.push({ runId: row.run_id, pid, terminated: terminatedOrphan });
    }

    // Clean up stale temporary credentials, custom JMX, properties, and PID markers
    const removedFiles = cleanupStaleRunTempArtifacts(runDir);
    report.staleTempFilesRemoved += removedFiles.length;

    // Reconcile any partial execution artifacts
    const artifactInfo = inspectPartialRunArtifacts(runDir, row.run_id);

    // Determine safe recovery outcome:
    // ONLY pre-launch runs conclusively known NOT to have started (no PID, no execution_started,
    // no JTL/log artifacts, and retry budget available) were eligible above.
    // All active/interrupted/ambiguous runs become FAILED with full diagnostic evidence.
    let recoveryStatus = 'INTERRUPTED_AMBIGUOUS';
    let recoveryNotes =
      'Backend restarted while execution state was active or ambiguous. Automatic replay is prohibited to prevent unintended duplicate load; operator must explicitly trigger a new run.';

    if (terminatedOrphan) {
      recoveryStatus = 'ORPHAN_TERMINATED';
      recoveryNotes = `Verified orphaned JMeter process (PID ${pid}) was still running after backend restart and was terminated cleanly.`;
    } else if (ownership.pidReused) {
      recoveryStatus = 'INTERRUPTED_PID_REUSED';
      recoveryNotes = `Recorded PID ${pid} is now held by an unrelated OS process; process was NOT killed (PID reuse protection). Run marked FAILED.`;
    } else if (!ownership.alive && (row.execution_started || artifactInfo.hasJtl || artifactInfo.hasLog)) {
      recoveryStatus = 'INTERRUPTED_PROCESS_EXITED';
      recoveryNotes = `JMeter process (PID ${pid || 'unknown'}) exited during backend downtime. Partial artifacts reconciled; automatic replay prohibited.`;
    }

    const existingHistory = Array.isArray(row.state_history_json) ? row.state_history_json : [];
    const nextHistory = [
      ...existingHistory,
      {
        from: row.status,
        to: 'FAILED',
        at: new Date().toISOString(),
        reason: `Crash recovery (${recoveryStatus})`,
      },
    ];

    const diagnostics = {
      recoveryStatus,
      recordedPid: pid || null,
      pidAliveAtRecovery: ownership.alive,
      verifiedOwner: ownership.verifiedOwner,
      pidReused: ownership.pidReused,
      terminatedOrphan,
      egressProxyPortWas: row.egress_proxy_port || null,
      staleTempFilesRemoved: removedFiles,
      partialArtifactsFound: artifactInfo.hasJtl || artifactInfo.hasLog,
      autoReplayBlocked: true,
    };

    await runQueueRepository.finalizeRun(
      {
        runId: row.run_id,
        status: 'FAILED',
        runRecord: {
          endedAt: new Date().toISOString(),
          elapsedSeconds: Number(row.elapsed_seconds || 0),
          exitCode: row.exit_code ?? null,
          signal: terminatedOrphan ? 'SIGKILL' : row.exit_signal || null,
          summary: artifactInfo.summary,
          infraSnapshot: row.infra_snapshot_json || null,
          stateHistory: nextHistory,
          artifacts: artifactInfo.artifacts,
          hasHtmlReport: false,
          dataQuality: artifactInfo.dataQuality,
          error: `Run interrupted by backend restart (${recoveryStatus}): ${recoveryNotes}`,
          authorizedTargetMeta: row.authorized_target_meta || {},
        },
        dataQualityStatus: artifactInfo.hasJtl ? 'partial' : 'missing',
        failureDiagnostics: diagnostics,
        recoveryStatus,
        recoveryNotes,
      },
      { pool }
    );

    report.reconciledFailed.push({
      runId: row.run_id,
      previousStatus: row.status,
      recoveryStatus,
      removedFiles,
    });
  }

  // 3. Scan disk for any untracked `.pedp-pid-*.json` orphan markers not in active DB query
  const diskScan = detectOrphanedProcesses(resultsDir, isPidAlive);
  for (const item of [...diskScan.orphans, ...diskScan.staleMarkers]) {
    if (seenRunIds.has(item.runId)) continue;
    const ownership = verifyProcessOwnership({
      pid: item.pid,
      runId: item.runId,
      isPidAlive,
      inspectProcessCommandLine,
    });
    if (ownership.alive && ownership.verifiedOwner) {
      const killed = Boolean(terminatePid(item.pid));
      report.orphansTerminated.push({ runId: item.runId, pid: item.pid, terminated: killed });
    } else if (ownership.pidReused) {
      report.pidReuseDetected.push({
        runId: item.runId,
        pid: item.pid,
        observedCommandLine: ownership.commandLine?.slice(0, 120) || null,
      });
    }
    const removedFiles = cleanupStaleRunTempArtifacts(path.dirname(item.markerPath));
    report.staleTempFilesRemoved += removedFiles.length;
  }

  await recordAuditEventAsync({
    action: 'CRASH_RECOVERY_COMPLETED',
    actor: 'system-recovery',
    entityType: 'platform_recovery',
    entityId: 'startup',
    outcome: 'completed',
    metadata: {
      requeuedPreLaunchCount: report.requeuedPreLaunch.length,
      reconciledFailedCount: report.reconciledFailed.length,
      orphansTerminatedCount: report.orphansTerminated.length,
      pidReuseDetectedCount: report.pidReuseDetected.length,
      staleTempFilesRemoved: report.staleTempFilesRemoved,
      eligibleQueuedRunsCount: report.eligibleQueuedRuns.length,
    },
    pool,
  });

  logger.info?.(
    `[pedp-recovery] Startup reconciliation complete: failed=${report.reconciledFailed.length}, orphansTerminated=${report.orphansTerminated.length}, pidReused=${report.pidReuseDetected.length}, queuedToResume=${report.eligibleQueuedRuns.length}, staleTempFilesRemoved=${report.staleTempFilesRemoved}`
  );

  return report;
}

module.exports = {
  verifyProcessOwnership,
  cleanupStaleRunTempArtifacts,
  reconcileOnStartup,
};
