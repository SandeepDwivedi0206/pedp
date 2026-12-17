const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const app = require('../../src/app');
const config = require('../../src/config/env');
const testService = require('../../src/services/testExecutionService');
const appConfigService = require('../../src/services/appConfigService');
const { RUN_STATES } = require('../../src/execution/runStateMachine');
const { startAuthorizingEgressProxy } = require('../../src/execution/egressProxy');
const { detectOrphanedProcesses } = require('../../src/execution/jmeterAdapter');

const ADMIN_TOKEN = config.security.adminApiToken;

const VALID_JTL = [
  'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads',
  '1767261600000,25,GET /api/claims,200,OK,vu-1,text,true,,512,64,2,2',
  '1767261602000,32,GET /api/claims,200,OK,vu-1,text,true,,512,64,2,2',
].join('\n');

function httpRequestViaProxy(proxyPort, targetUrl, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method,
        path: targetUrl,
        headers: { Host: new URL(targetUrl).host },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

function sendConnectViaProxy(proxyPort, authority) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: proxyPort }, () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk.toString('utf8');
      if (data.includes('\r\n\r\n')) {
        socket.destroy();
        const statusLine = data.split('\r\n')[0];
        const status = Number.parseInt(statusLine.split(' ')[1], 10);
        resolve({ status, statusLine, raw: data });
      }
    });
    socket.on('error', reject);
  });
}

function createMockChild(pid = 91000) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.signals = [];
  child.kill = (sig) => {
    child.signals.push(sig);
    return true;
  };
  return child;
}

describe('P2.1 JMeter Network Security, Process Recovery & Measurement Integrity Verification', () => {
  let upstreamServer;
  let upstreamPort;
  let upstreamHits = 0;

  let tempRoot;
  let tempResultsDir;
  let tempTargetsPath;
  let savedEnv = {};

  const ENV_KEYS = [
    'JMETER_RESULTS_DIR',
    'PEDP_APP_TARGETS_PATH',
    'PEDP_ALLOWED_TARGET_HOSTS',
    'PEDP_ALLOWED_PRIVATE_CIDRS',
    'PEDP_ALLOW_PRIVATE_TARGETS',
    'PEDP_ALLOWED_TARGET_PORTS',
  ];

  before(async () => {
    upstreamServer = http.createServer((req, res) => {
      upstreamHits += 1;
      if (req.url === '/redirect-meta') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, host: req.headers.host, path: req.url }));
    });
    await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    upstreamPort = upstreamServer.address().port;
  });

  after(async () => {
    if (upstreamServer) {
      await new Promise((resolve) => upstreamServer.close(resolve));
    }
  });

  beforeEach(() => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pedp-p2-1-'));
    tempResultsDir = path.join(tempRoot, 'results');
    tempTargetsPath = path.join(tempRoot, 'app-targets.json');
    fs.mkdirSync(tempResultsDir, { recursive: true });
    process.env.JMETER_RESULTS_DIR = tempResultsDir;
    process.env.PEDP_APP_TARGETS_PATH = tempTargetsPath;
    delete process.env.PEDP_ALLOWED_TARGET_HOSTS;
    delete process.env.PEDP_ALLOWED_PRIVATE_CIDRS;
    delete process.env.PEDP_ALLOW_PRIVATE_TARGETS;
    delete process.env.PEDP_ALLOWED_TARGET_PORTS;
    upstreamHits = 0;
    testService.resetStateForTesting();
    appConfigService.resetCacheForTesting();
  });

  afterEach(() => {
    testService.resetStateForTesting();
    appConfigService.resetCacheForTesting();
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('defeats mid-run TTL=0 DNS rebinding to metadata and unauthorized RFC1918 IPs at the proxy layer while preserving authorized QA targets', async () => {
    process.env.PEDP_ALLOWED_TARGET_HOSTS = 'rebind.qa.internal';
    process.env.PEDP_ALLOWED_PRIVATE_CIDRS = '127.0.0.1/32';

    let phase = 'authorized';
    const dnsLookup = async () => {
      if (phase === 'authorized') return [{ address: '127.0.0.1', family: 4 }];
      if (phase === 'metadata') return [{ address: '169.254.169.254', family: 4 }];
      if (phase === 'unauthorized-rfc1918') return [{ address: '10.99.5.10', family: 4 }];
      return [{ address: '::ffff:169.254.169.254', family: 6 }];
    };

    const proxy = await startAuthorizingEgressProxy({
      allowedTargetUrl: `http://rebind.qa.internal:${upstreamPort}`,
      isBuiltIn: false,
      dnsLookup,
    });

    try {
      // 1. Authorized QA private target succeeds through DNS-pinned proxy
      const okRes = await httpRequestViaProxy(
        proxy.port,
        `http://rebind.qa.internal:${upstreamPort}/health`
      );
      assert.equal(okRes.status, 200);
      assert.equal(upstreamHits, 1);

      // 2. DNS rebinds mid-run to AWS/Azure/GCP metadata IP -> blocked at proxy (0 packets to metadata)
      phase = 'metadata';
      const metaRes = await httpRequestViaProxy(
        proxy.port,
        `http://rebind.qa.internal:${upstreamPort}/health`
      );
      assert.equal(metaRes.status, 403);
      assert.match(metaRes.body, /TargetBlockedByPolicy/);

      // 3. DNS rebinds mid-run to unauthorized RFC1918 subnet -> blocked at proxy
      phase = 'unauthorized-rfc1918';
      const rfcRes = await httpRequestViaProxy(
        proxy.port,
        `http://rebind.qa.internal:${upstreamPort}/health`
      );
      assert.equal(rfcRes.status, 403);
      assert.match(rfcRes.body, /PrivateTargetNotAuthorized/);

      // 4. DNS rebinds to IPv4-mapped IPv6 metadata -> blocked at proxy
      phase = 'ipv6-meta';
      const v6Res = await httpRequestViaProxy(
        proxy.port,
        `http://rebind.qa.internal:${upstreamPort}/health`
      );
      assert.equal(v6Res.status, 403);
      assert.match(v6Res.body, /TargetBlockedByPolicy/);

      // 5. Proxy-layer redirect SSRF blocking even if JMX had follow_redirects=true
      phase = 'authorized';
      const redirRes = await httpRequestViaProxy(
        proxy.port,
        `http://rebind.qa.internal:${upstreamPort}/redirect-meta`
      );
      assert.equal(redirRes.status, 403);
      assert.match(redirRes.body, /RedirectBlockedByPolicy/);

      const stats = proxy.getStats();
      assert.equal(stats.totalForwarded, 1);
      assert.equal(stats.totalBlocked, 4);
    } finally {
      await proxy.close();
    }
  });

  it('blocks cloud metadata, unauthorized loopback, RFC1918, internal Docker infra, and unauthorized ports/protocols via HTTP and HTTPS CONNECT', async () => {
    process.env.PEDP_ALLOWED_TARGET_HOSTS = 'staging.qa.internal';
    process.env.PEDP_ALLOWED_PRIVATE_CIDRS = '127.0.0.1/32';

    const httpProxy = await startAuthorizingEgressProxy({
      allowedTargetUrl: `http://staging.qa.internal:${upstreamPort}`,
      isBuiltIn: false,
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    });

    const httpsProxy = await startAuthorizingEgressProxy({
      allowedTargetUrl: 'https://staging.qa.internal:443',
      isBuiltIn: false,
      dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
    });

    try {
      const forbiddenHttpTargets = [
        'http://169.254.169.254/latest/meta-data/',
        'http://metadata.google.internal/computeMetadata/v1/',
        'http://127.0.0.1:9999/admin',
        'http://[::1]:8080/secret',
        'http://10.0.0.1:8080/internal',
        'http://172.16.0.10:8080/internal',
        'http://192.168.1.50:8080/internal',
        'http://postgres:5432/',
        'http://redis:6379/',
        'http://datadog-agent:8126/v0.4/traces',
        'http://staging.qa.internal:5432/',
      ];

      for (const badUrl of forbiddenHttpTargets) {
        const res = await httpRequestViaProxy(httpProxy.port, badUrl);
        assert.equal(res.status, 403, `Expected 403 for ${badUrl}, got ${res.status}`);
      }

      // HTTPS CONNECT to metadata, Docker infra, unauthorized RFC1918, and rebinding host
      const forbiddenConnects = [
        '169.254.169.254:443',
        'postgres:5432',
        'redis:6379',
        '10.0.0.1:443',
        '127.0.0.1:3001',
        'staging.qa.internal:443', // DNS resolves to 169.254.169.254 in httpsProxy!
      ];

      for (const authority of forbiddenConnects) {
        const res = await sendConnectViaProxy(httpsProxy.port, authority);
        assert.equal(res.status, 403, `Expected CONNECT 403 for ${authority}, got ${res.status}`);
      }
    } finally {
      await httpProxy.close();
      await httpsProxy.close();
    }
  });

  it('handles backend shutdown while JMeter is running: terminates child, closes proxy, and removes temporary credentials', async () => {
    process.env.PEDP_ALLOWED_PRIVATE_CIDRS = '127.0.0.1/32';
    const appRes = await request(app)
      .post('/api/apps')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        name: 'Shutdown Test App',
        baseUrl: `http://127.0.0.1:${upstreamPort}`,
        headers: { Authorization: 'Bearer temp_cred_must_be_deleted_on_shutdown' },
        endpoints: [{ label: 'Health', method: 'GET', path: '/health', weight: 100 }],
      });
    assert.equal(appRes.status, 201);

    let spawnedChild = null;
    let proxyPortSeen = null;
    let tempFilesSeen = [];

    testService.configureExecutorForTesting({
      progressPollMs: 0,
      spawnImpl: (_cmd, args) => {
        spawnedChild = createMockChild(92001);
        const pIdx = args.indexOf('-P');
        if (pIdx >= 0) proxyPortSeen = Number(args[pIdx + 1]);
        const jmxPath = args[args.indexOf('-t') + 1];
        tempFilesSeen = [jmxPath, ...args.filter((_, i) => args[i - 1] === '-q')];
        return spawnedChild;
      },
    });

    const startRes = await request(app)
      .post('/api/tests/runs')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({ appId: appRes.body.data.id, scenario: 'smoke', users: 2, rampUp: 1, duration: 30 });
    assert.equal(startRes.status, 202);
    const runId = startRes.body.data.runId;

    await new Promise((r) => setTimeout(r, 35));
    assert.ok(spawnedChild, 'JMeter child should have been spawned');
    assert.ok(proxyPortSeen > 0, 'Egress proxy port must be passed to JMeter via -P');
    assert.ok(tempFilesSeen.some((f) => fs.existsSync(f)), 'Ephemeral files exist while running');

    // Simulate backend SIGTERM/SIGINT graceful shutdown while JMeter is still running
    await testService.cleanupActiveRunsOnShutdown();

    // Child must be terminated, temp credential files wiped, lock cleared, and proxy closed
    assert.ok(
      spawnedChild.signals.includes('SIGKILL') || spawnedChild.signals.includes('SIGTERM'),
      'Backend shutdown must signal active JMeter child'
    );
    for (const f of tempFilesSeen) {
      assert.equal(fs.existsSync(f), false, `Temp file ${f} must be removed on shutdown`);
    }
    const runDir = path.join(tempResultsDir, runId);
    const leftover = fs.readdirSync(runDir).filter((f) => f.startsWith('.pedp-'));
    assert.deepEqual(leftover, [], 'No .pedp-* temp or PID files may remain after shutdown');
    assert.equal(testService.getActiveStatus().active, false);

    // Verify ephemeral egress proxy port is closed
    await assert.rejects(
      () => httpRequestViaProxy(proxyPortSeen, `http://127.0.0.1:${upstreamPort}/health`),
      /ECONNREFUSED|ECONNRESET/
    );
  });

  it('detects live orphaned JMeter processes vs dead stale PID markers', () => {
    const dirLive = path.join(tempResultsDir, 'load-orphan-live');
    const dirDead = path.join(tempResultsDir, 'load-orphan-dead');
    fs.mkdirSync(dirLive, { recursive: true });
    fs.mkdirSync(dirDead, { recursive: true });
    fs.writeFileSync(
      path.join(dirLive, '.pedp-pid-load-orphan-live.json'),
      JSON.stringify({ runId: 'load-orphan-live', pid: 44444, startedAt: '2026-12-17T00:00:00Z' })
    );
    fs.writeFileSync(
      path.join(dirDead, '.pedp-pid-load-orphan-dead.json'),
      JSON.stringify({ runId: 'load-orphan-dead', pid: 55555, startedAt: '2026-12-17T00:00:00Z' })
    );

    const scan = detectOrphanedProcesses(tempResultsDir, (pid) => pid === 44444);
    assert.equal(scan.orphans.length, 1);
    assert.equal(scan.orphans[0].pid, 44444);
    assert.equal(scan.staleMarkers.length, 1);
    assert.equal(scan.staleMarkers[0].pid, 55555);
  });

  it('enforces single-execution lock under simultaneous concurrent POST /api/tests/runs requests', async () => {
    let heldChild = null;
    testService.configureExecutorForTesting({
      progressPollMs: 0,
      spawnImpl: () => {
        heldChild = createMockChild(93001);
        return heldChild;
      },
    });

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post('/api/tests/runs')
          .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
          .send({ scenario: 'smoke', users: 2, rampUp: 1, duration: 10 })
      )
    );

    const accepted = responses.filter((r) => r.status === 202);
    const rejected = responses.filter((r) => r.status === 409);
    assert.equal(accepted.length, 1, 'Exactly one concurrent run request may be accepted');
    assert.equal(rejected.length, 4, 'All other simultaneous requests must receive 409');

    await testService.cleanupActiveRunsOnShutdown();
  });

  it('never marks a run COMPLETED for empty JTL, zero-request JTL, truncated JTL, failed safety guard, or incomplete HTML report', async () => {
    const cases = [
      {
        name: 'empty JTL (0 bytes)',
        setup: (jtlPath, htmlDir) => {
          fs.writeFileSync(jtlPath, '', 'utf8');
          fs.mkdirSync(htmlDir, { recursive: true });
          fs.writeFileSync(path.join(htmlDir, 'index.html'), '<html>ok</html>', 'utf8');
          fs.writeFileSync(path.join(htmlDir, 'statistics.json'), JSON.stringify({ Total: { sampleCount: 0 } }), 'utf8');
        },
        expectError: /empty/i,
      },
      {
        name: 'header-only zero-request JTL',
        setup: (jtlPath, htmlDir) => {
          fs.writeFileSync(jtlPath, 'timeStamp,elapsed,label,success\n', 'utf8');
          fs.mkdirSync(htmlDir, { recursive: true });
          fs.writeFileSync(path.join(htmlDir, 'index.html'), '<html>ok</html>', 'utf8');
          fs.writeFileSync(path.join(htmlDir, 'statistics.json'), JSON.stringify({ Total: { sampleCount: 0 } }), 'utf8');
        },
        expectError: /0 measured HTTP requests/i,
      },
      {
        name: 'truncated JTL (partial tail line)',
        setup: (jtlPath, htmlDir) => {
          fs.writeFileSync(jtlPath, `${VALID_JTL}\n1767261604000,55,"GET /api/cut`, 'utf8');
          fs.mkdirSync(htmlDir, { recursive: true });
          fs.writeFileSync(path.join(htmlDir, 'index.html'), '<html>ok</html>', 'utf8');
          fs.writeFileSync(path.join(htmlDir, 'statistics.json'), JSON.stringify({ Total: { sampleCount: 2 } }), 'utf8');
        },
        expectError: /truncated or malformed/i,
      },
      {
        name: 'failed Safety Threshold Guard (exit 0)',
        setup: (jtlPath, htmlDir, logPath) => {
          fs.writeFileSync(jtlPath, `${VALID_JTL}\n`, 'utf8');
          fs.mkdirSync(htmlDir, { recursive: true });
          fs.writeFileSync(path.join(htmlDir, 'index.html'), '<html>ok</html>', 'utf8');
          fs.writeFileSync(path.join(htmlDir, 'statistics.json'), JSON.stringify({ Total: { sampleCount: 2 } }), 'utf8');
          fs.writeFileSync(
            logPath,
            '2026-12-17 10:00:05 WARN [PEDP-SAFETY-GUARD] Breaking point threshold reached after 100 samples: errorRate=22.00% (limit=15.00%). Stopping test cleanly.\n',
            'utf8'
          );
        },
        expectError: /Safety Threshold Guard/i,
      },
      {
        name: 'incomplete HTML report (missing statistics.json)',
        setup: (jtlPath, htmlDir) => {
          fs.writeFileSync(jtlPath, `${VALID_JTL}\n`, 'utf8');
          fs.mkdirSync(htmlDir, { recursive: true });
          fs.writeFileSync(path.join(htmlDir, 'index.html'), '<html>partial</html>', 'utf8');
          // statistics.json intentionally omitted
        },
        expectError: /HTML dashboard report is incomplete/i,
      },
      {
        name: 'corrupt HTML report (invalid JSON in statistics.json)',
        setup: (jtlPath, htmlDir) => {
          fs.writeFileSync(jtlPath, `${VALID_JTL}\n`, 'utf8');
          fs.mkdirSync(htmlDir, { recursive: true });
          fs.writeFileSync(path.join(htmlDir, 'index.html'), '<html>partial</html>', 'utf8');
          fs.writeFileSync(path.join(htmlDir, 'statistics.json'), '{not-valid-json', 'utf8');
        },
        expectError: /HTML dashboard report is incomplete/i,
      },
    ];

    for (const tc of cases) {
      testService.configureExecutorForTesting({
        progressPollMs: 0,
        spawnImpl: (_cmd, args) => {
          const child = createMockChild(94000);
          const jtlPath = args[args.indexOf('-l') + 1];
          const htmlDir = args[args.indexOf('-o') + 1];
          const logPath = args[args.indexOf('-j') + 1];
          setImmediate(() => {
            tc.setup(jtlPath, htmlDir, logPath);
            child.emit('close', 0, null);
          });
          return child;
        },
      });

      const res = await request(app)
        .post('/api/tests/runs')
        .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
        .send({ scenario: 'stress', users: 8, rampUp: 2, duration: 10 });
      assert.equal(res.status, 202, `Case '${tc.name}' should accept launch`);
      await testService.waitForRunCompletion(res.body.data.runId);

      const detail = testService.getRunById(res.body.data.runId);
      assert.equal(
        detail.status,
        RUN_STATES.FAILED,
        `Case '${tc.name}' must end in FAILED, got ${detail.status}`
      );
      assert.match(detail.error || '', tc.expectError, `Case '${tc.name}' error mismatch`);
    }
  });
});
