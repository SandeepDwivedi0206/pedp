const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { listMigrationFiles, computeChecksum } = require('../../src/db/migrate');
const { sanitizeAuditValue } = require('../../src/persistence/auditRepository');
const { verifyProcessOwnership } = require('../../src/persistence/crashRecovery');
const { getRetentionConfig } = require('../../src/persistence/retentionService');

describe('P3 Persistence, Migration, Crash Recovery & Audit Sanitization (Unit)', () => {
  it('loads ordered SQL migrations with deterministic SHA-256 checksums and non-destructive perf_ prefix', () => {
    const files = listMigrationFiles();
    assert.ok(files.length >= 3, 'Expected at least 3 ordered migrations');
    assert.equal(files[0].version, '001');
    assert.equal(files[1].version, '002');
    assert.equal(files[2].version, '003');

    for (const file of files) {
      assert.equal(file.checksum, computeChecksum(file.sql));
      assert.equal(file.checksum.length, 64);
      // Ensure migrations never touch synthetic Billing tables
      assert.doesNotMatch(file.sql, /DROP\s+TABLE\s+.*(claims|payments)/i);
      assert.doesNotMatch(file.sql, /ALTER\s+TABLE\s+(claims|payments)/i);
    }
  });

  it('strips sensitive keys and secrets recursively from audit metadata payloads', () => {
    const dirty = {
      appId: 'qa-app',
      authorization: 'Bearer super_secret_jwt_12345',
      api_key: 'sk-live-secret-999',
      nested: {
        password: 'MySecretPassword!',
        token: 'tok_abc',
        safeField: 'http://user:pass123@qa.internal:8080/health',
      },
    };
    const clean = sanitizeAuditValue(dirty);
    const serialized = JSON.stringify(clean);
    assert.equal(clean.authorization, '[REDACTED]');
    assert.equal(clean.api_key, '[REDACTED]');
    assert.equal(clean.nested.password, '[REDACTED]');
    assert.equal(clean.nested.token, '[REDACTED]');
    assert.ok(!serialized.includes('super_secret_jwt_12345'));
    assert.ok(!serialized.includes('sk-live-secret-999'));
    assert.ok(!serialized.includes('MySecretPassword!'));
    assert.ok(!serialized.includes('pass123'));
  });

  it('protects against OS PID reuse by verifying process command-line identity before termination', () => {
    const verified = verifyProcessOwnership({
      pid: 42001,
      runId: 'load-20261217-abc123',
      processFingerprint: 'load-20261217-abc123',
      isPidAlive: () => true,
      inspectProcessCommandLine: () =>
        'java -Xms256m -jar /opt/jmeter/bin/ApacheJMeter.jar -n -l /results/load-20261217-abc123/results.jtl',
    });
    assert.equal(verified.alive, true);
    assert.equal(verified.verifiedOwner, true);
    assert.equal(verified.pidReused, false);

    // Unrelated process reusing the same PID after crash
    const reused = verifyProcessOwnership({
      pid: 42001,
      runId: 'load-20261217-abc123',
      processFingerprint: 'load-20261217-abc123',
      isPidAlive: () => true,
      inspectProcessCommandLine: () => '/usr/lib/postgresql/16/bin/postgres -D /var/lib/postgresql/data',
    });
    assert.equal(reused.alive, true);
    assert.equal(reused.verifiedOwner, false);
    assert.equal(reused.pidReused, true);

    // Alive PID with unreadable command line must never be blindly killed
    const unreadable = verifyProcessOwnership({
      pid: 42001,
      runId: 'load-20261217-abc123',
      isPidAlive: () => true,
      inspectProcessCommandLine: () => null,
    });
    assert.equal(unreadable.alive, true);
    assert.equal(unreadable.verifiedOwner, false);

    // Dead PID
    const dead = verifyProcessOwnership({
      pid: 42001,
      runId: 'load-20261217-abc123',
      isPidAlive: () => false,
      inspectProcessCommandLine: () => 'should-not-matter',
    });
    assert.equal(dead.alive, false);
    assert.equal(dead.verifiedOwner, false);
  });

  it('resolves retention policy defaults safely with explicit opt-in flags defaulted to false', () => {
    const policy = getRetentionConfig();
    assert.ok(policy.completedMetadataDays >= 1);
    assert.ok(policy.failedCancelledMetadataDays >= 1);
    assert.ok(policy.artifactDays >= 1);
    assert.ok(policy.auditDays >= 1);
    assert.equal(policy.includeBaselineReferenced, false);
    assert.equal(policy.allowAuditPurge, false);
    assert.equal(policy.dryRun, false);
  });
});
