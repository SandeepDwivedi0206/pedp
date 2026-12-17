const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {
  validateTargetUrl,
  resolveAndAuthorizeTarget,
  authorizedFetch,
  redactSensitiveText,
} = require('../../src/security/targetPolicy');

const POLICY_ENV_KEYS = [
  'PEDP_ALLOWED_TARGET_HOSTS',
  'PEDP_ALLOWED_PRIVATE_CIDRS',
  'PEDP_ALLOW_PRIVATE_TARGETS',
  'PEDP_ALLOWED_TARGET_PORTS',
];

function snapshotPolicyEnv() {
  const snap = {};
  for (const key of POLICY_ENV_KEYS) {
    snap[key] = process.env[key];
  }
  return snap;
}

function restorePolicyEnv(snap) {
  for (const key of POLICY_ENV_KEYS) {
    if (snap[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = snap[key];
    }
  }
}

describe('P1 Target Security Policy (SSRF, DNS Rebinding, Private Network Allowlist)', () => {
  let savedEnv;

  beforeEach(() => {
    savedEnv = snapshotPolicyEnv();
    for (const key of POLICY_ENV_KEYS) {
      delete process.env[key];
    }
  });

  afterEach(() => {
    restorePolicyEnv(savedEnv);
  });

  it('denies unauthorized external and private targets by default', () => {
    assert.throws(
      () => validateTargetUrl('https://example.com'),
      (err) => err.statusCode === 403 && err.code === 'TargetNotAuthorized'
    );

    assert.throws(
      () => validateTargetUrl('http://10.0.0.5:8080'),
      (err) => err.statusCode === 403 && err.code === 'PrivateTargetNotAuthorized'
    );

    assert.throws(
      () => validateTargetUrl('http://127.0.0.1:8080'),
      (err) => err.statusCode === 403 && err.code === 'PrivateTargetNotAuthorized'
    );

    assert.throws(
      () => validateTargetUrl('http://[::1]:8080'),
      (err) => err.statusCode === 403 && err.code === 'PrivateTargetNotAuthorized'
    );
  });

  it('rejects non-HTTP(S) schemes and embedded URL credentials', () => {
    assert.throws(
      () => validateTargetUrl('file:///etc/passwd'),
      (err) => err.statusCode === 400
    );
    assert.throws(
      () => validateTargetUrl('http://admin:supersecret@staging.example.com'),
      (err) => err.statusCode === 400
    );
  });

  it('always blocks cloud metadata and link-local addresses even when explicitly allowlisted', async () => {
    process.env.PEDP_ALLOWED_TARGET_HOSTS =
      '169.254.169.254,metadata.google.internal,evil-meta.qa.internal';
    process.env.PEDP_ALLOWED_PRIVATE_CIDRS = '169.254.0.0/16,fe80::/10,fd00:ec2::254/128';
    process.env.PEDP_ALLOW_PRIVATE_TARGETS = 'true';

    assert.throws(
      () => validateTargetUrl('http://169.254.169.254/latest/meta-data/'),
      (err) => err.statusCode === 403 && err.code === 'TargetBlockedByPolicy'
    );

    assert.throws(
      () => validateTargetUrl('http://metadata.google.internal/computeMetadata/v1/'),
      (err) => err.statusCode === 403 && err.code === 'TargetBlockedByPolicy'
    );

    await assert.rejects(
      () =>
        resolveAndAuthorizeTarget('http://evil-meta.qa.internal/health', {
          dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
        }),
      (err) => err.statusCode === 403 && err.code === 'TargetBlockedByPolicy'
    );

    await assert.rejects(
      () =>
        resolveAndAuthorizeTarget('http://evil-meta.qa.internal/health', {
          dnsLookup: async () => [{ address: '::ffff:169.254.169.254', family: 6 }],
        }),
      (err) => err.statusCode === 403 && err.code === 'TargetBlockedByPolicy'
    );

    await assert.rejects(
      () =>
        resolveAndAuthorizeTarget('http://evil-meta.qa.internal/health', {
          dnsLookup: async () => [{ address: 'fd00:ec2::254', family: 6 }],
        }),
      (err) => err.statusCode === 403 && err.code === 'TargetBlockedByPolicy'
    );
  });

  it('blocks internal PEDP infrastructure hosts and infrastructure ports by default', () => {
    process.env.PEDP_ALLOWED_TARGET_HOSTS = '*.staging.internal';
    assert.throws(
      () => validateTargetUrl('http://postgres:5432'),
      (err) => err.statusCode === 403
    );
    assert.throws(
      () => validateTargetUrl('http://redis:6379'),
      (err) => err.statusCode === 403
    );
    assert.throws(
      () => validateTargetUrl('http://api.staging.internal:5432'),
      (err) => err.statusCode === 403 && err.code === 'TargetPortNotAuthorized'
    );
  });

  it('permits explicitly authorized private QA/staging CIDR networks while blocking other private ranges', async () => {
    process.env.PEDP_ALLOWED_PRIVATE_CIDRS = '10.42.0.0/16';
    process.env.PEDP_ALLOWED_TARGET_HOSTS = 'qa-billing.corp.internal';

    const authorized = await resolveAndAuthorizeTarget('http://qa-billing.corp.internal:8080/health', {
      dnsLookup: async () => [{ address: '10.42.5.10', family: 4 }],
    });
    assert.equal(authorized.pinnedIp, '10.42.5.10');
    assert.equal(authorized.pinnedFamily, 4);

    // Direct IP inside authorized CIDR also allowed
    const directAuthorized = await resolveAndAuthorizeTarget('http://10.42.9.20:8080/health');
    assert.equal(directAuthorized.pinnedIp, '10.42.9.20');

    // Different private subnet NOT in PEDP_ALLOWED_PRIVATE_CIDRS must be rejected
    await assert.rejects(
      () =>
        resolveAndAuthorizeTarget('http://qa-billing.corp.internal:8080/health', {
          dnsLookup: async () => [{ address: '10.99.5.10', family: 4 }],
        }),
      (err) => err.statusCode === 403 && err.code === 'PrivateTargetNotAuthorized'
    );
  });

  it('permits private IPs for allowlisted hostnames when PEDP_ALLOW_PRIVATE_TARGETS=true', async () => {
    process.env.PEDP_ALLOWED_TARGET_HOSTS = '*.qa.internal';
    process.env.PEDP_ALLOW_PRIVATE_TARGETS = 'true';

    const ok = await resolveAndAuthorizeTarget('http://checkout.qa.internal:3000/api/health', {
      dnsLookup: async () => [{ address: '192.168.50.12', family: 4 }],
    });
    assert.equal(ok.pinnedIp, '192.168.50.12');

    // Non-allowlisted hostname still denied
    await assert.rejects(
      () =>
        resolveAndAuthorizeTarget('http://secret.prod.internal:3000/api/health', {
          dnsLookup: async () => [{ address: '192.168.50.12', family: 4 }],
        }),
      (err) => err.statusCode === 403 && err.code === 'TargetNotAuthorized'
    );
  });

  it('blocks DNS rebinding via multi-record lookups containing any unauthorized IP', async () => {
    process.env.PEDP_ALLOWED_TARGET_HOSTS = 'rebind.example.com';

    await assert.rejects(
      () =>
        resolveAndAuthorizeTarget('https://rebind.example.com/api', {
          dnsLookup: async () => [
            { address: '93.184.216.34', family: 4 },
            { address: '127.0.0.1', family: 4 },
          ],
        }),
      (err) => err.statusCode === 403 && err.code === 'PrivateTargetNotAuthorized'
    );
  });

  it('allows built-in sample-billing target without extra env allowlist', async () => {
    const builtIn = await resolveAndAuthorizeTarget('http://127.0.0.1:3001/health', {
      isBuiltIn: true,
    });
    assert.equal(builtIn.pinnedIp, '127.0.0.1');
  });

  describe('authorizedFetch DNS pinning and redirect SSRF blocking', () => {
    let server;
    let port;

    before(async () => {
      server = http.createServer((req, res) => {
        if (req.url === '/ok') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, host: req.headers.host }));
          return;
        }
        if (req.url === '/redirect-metadata') {
          res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      port = server.address().port;
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
    });

    it('pins the validated IP on the outbound socket so DNS rebinding cannot occur mid-request', async () => {
      process.env.PEDP_ALLOWED_TARGET_HOSTS = 'pinned.qa.internal';
      process.env.PEDP_ALLOWED_PRIVATE_CIDRS = '127.0.0.1/32';

      let lookupCalls = 0;
      const dnsLookup = async () => {
        lookupCalls += 1;
        if (lookupCalls === 1) {
          return [{ address: '127.0.0.1', family: 4 }];
        }
        // If http.request re-resolved DNS instead of using pinned IP, this would rebind to metadata IP
        return [{ address: '169.254.169.254', family: 4 }];
      };

      const res = await authorizedFetch(
        `http://pinned.qa.internal:${port}/ok`,
        { method: 'GET', timeoutMs: 3000 },
        { dnsLookup }
      );
      assert.equal(res.status, 200);
      assert.equal(lookupCalls, 1, 'DNS must be resolved exactly once and pinned to the socket');
      const body = JSON.parse(await res.text());
      assert.equal(body.ok, true);
      assert.equal(body.host, `pinned.qa.internal:${port}`);
    });

    it('blocks 3xx redirects to prevent redirect-based SSRF to cloud metadata', async () => {
      process.env.PEDP_ALLOWED_PRIVATE_CIDRS = '127.0.0.1/32';

      await assert.rejects(
        () =>
          authorizedFetch(`http://127.0.0.1:${port}/redirect-metadata`, {
            method: 'GET',
            timeoutMs: 3000,
          }),
        (err) => err.statusCode === 403 && err.code === 'RedirectBlockedByPolicy'
      );
    });
  });

  it('redactSensitiveText strips URL credentials, Bearer tokens, and secret key-value pairs', () => {
    const raw =
      'Failed calling https://user:topsecret@api.example.com?api_key=sk_live_12345 with Authorization: Bearer eyJhbGciOi.payload.sig and password=my_pw';
    const cleaned = redactSensitiveText(raw);
    assert.ok(!cleaned.includes('topsecret'));
    assert.ok(!cleaned.includes('sk_live_12345'));
    assert.ok(!cleaned.includes('eyJhbGciOi'));
    assert.ok(!cleaned.includes('my_pw'));
    assert.ok(cleaned.includes('[REDACTED]'));
  });
});
