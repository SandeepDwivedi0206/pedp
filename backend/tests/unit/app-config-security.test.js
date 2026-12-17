const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const app = require('../../src/app');
const config = require('../../src/config/env');
const appConfigService = require('../../src/services/appConfigService');

const ADMIN_TOKEN = config.security.adminApiToken;

describe('P1 App Registry, Credential Redaction, and Execution Policy API', () => {
  let server;
  let port;
  let lastAuthHeaderSeen = null;
  let tempDir;
  let tempTargetsPath;
  let savedEnv = {};

  const ENV_KEYS = [
    'PEDP_APP_TARGETS_PATH',
    'PEDP_ALLOWED_TARGET_HOSTS',
    'PEDP_ALLOWED_PRIVATE_CIDRS',
    'PEDP_ALLOW_PRIVATE_TARGETS',
    'PEDP_ALLOWED_TARGET_PORTS',
    'PEDP_SECRET_ENCRYPTION_KEY',
  ];

  before(async () => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pedp-p1-apps-'));
    tempTargetsPath = path.join(tempDir, 'app-targets.json');
    process.env.PEDP_APP_TARGETS_PATH = tempTargetsPath;
    process.env.PEDP_SECRET_ENCRYPTION_KEY = 'unit-test-encryption-key-p1-security';
    delete process.env.PEDP_ALLOWED_TARGET_HOSTS;
    delete process.env.PEDP_ALLOWED_PRIVATE_CIDRS;
    delete process.env.PEDP_ALLOW_PRIVATE_TARGETS;
    delete process.env.PEDP_ALLOWED_TARGET_PORTS;
    appConfigService.resetCacheForTesting();

    server = http.createServer((req, res) => {
      lastAuthHeaderSeen = req.headers.authorization || null;
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (req.url === '/redirect-ssrf') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ path: req.url }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    appConfigService.resetCacheForTesting();
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps built-in sample-billing target available without extra allowlist', async () => {
    const res = await request(app).get('/api/apps');
    assert.equal(res.status, 200);
    const builtIn = res.body.data.find((a) => a.id === 'sample-billing');
    assert.ok(builtIn, 'Built-in sample-billing app must exist');
    assert.equal(builtIn.builtIn, true);
  });

  it('rejects unauthorized external, metadata, and private targets on POST /api/apps', async () => {
    const externalRes = await request(app)
      .post('/api/apps')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        name: 'Unauthorized External',
        baseUrl: 'https://evil.example.com',
        endpoints: [{ method: 'GET', path: '/health', weight: 100 }],
      });
    assert.equal(externalRes.status, 403);

    const metadataRes = await request(app)
      .post('/api/apps')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        name: 'AWS Metadata',
        baseUrl: 'http://169.254.169.254',
        endpoints: [{ method: 'GET', path: '/latest/meta-data/', weight: 100 }],
      });
    assert.equal(metadataRes.status, 403);

    const privateRes = await request(app)
      .post('/api/apps')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        name: 'Unauthorized Private',
        baseUrl: `http://127.0.0.1:${port}`,
        endpoints: [{ method: 'GET', path: '/health', weight: 100 }],
      });
    assert.equal(privateRes.status, 403);
  });

  it('accepts explicitly authorized private target, encrypts credentials at rest, redacts API responses, and blocks redirects', async () => {
    process.env.PEDP_ALLOWED_PRIVATE_CIDRS = '127.0.0.1/32';
    const secretToken = 'Bearer pedp_super_secret_qa_token_98765';

    const createRes = await request(app)
      .post('/api/apps')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        name: 'Authorized QA Service',
        baseUrl: `http://127.0.0.1:${port}`,
        healthPath: '/health',
        headers: {
          Authorization: secretToken,
          'X-Trace-Env': 'qa',
        },
        endpoints: [{ label: 'Health', method: 'GET', path: '/health', weight: 100 }],
      });

    assert.equal(createRes.status, 201);
    const createdId = createRes.body.data.id;
    assert.equal(createRes.body.data.hasAuthHeader, true);
    assert.equal(createRes.body.data.headers.Authorization, '[REDACTED]');
    assert.equal(createRes.body.data.headers['X-Trace-Env'], 'qa');
    assert.ok(!JSON.stringify(createRes.body).includes('pedp_super_secret_qa_token_98765'));

    // Disk persistence must never contain plaintext secret
    const rawDisk = fs.readFileSync(tempTargetsPath, 'utf8');
    assert.ok(!rawDisk.includes('pedp_super_secret_qa_token_98765'), 'Secret must be encrypted at rest');
    assert.ok(rawDisk.includes('"__enc": "v1"'), 'Encrypted envelope expected on disk');

    // GET /api/apps must never expose the secret
    const listRes = await request(app).get('/api/apps');
    assert.equal(listRes.status, 200);
    assert.ok(!JSON.stringify(listRes.body).includes('pedp_super_secret_qa_token_98765'));
    const listedApp = listRes.body.data.find((a) => a.id === createdId);
    assert.ok(listedApp);
    assert.equal(listedApp.headers.Authorization, '[REDACTED]');

    // test-connection decrypts header for outbound request and never leaks it in response
    lastAuthHeaderSeen = null;
    const connRes = await request(app)
      .post(`/api/apps/${createdId}/test-connection`)
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN);
    assert.equal(connRes.status, 200);
    assert.equal(connRes.body.data.reachable, true);
    assert.equal(connRes.body.data.statusCode, 200);
    assert.equal(lastAuthHeaderSeen, secretToken);
    assert.ok(!JSON.stringify(connRes.body).includes('pedp_super_secret_qa_token_98765'));

    // Updating without re-sending Authorization preserves the stored encrypted secret
    const updateRes = await request(app)
      .put(`/api/apps/${createdId}`)
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        name: 'Authorized QA Service Updated',
        baseUrl: `http://127.0.0.1:${port}`,
        healthPath: '/redirect-ssrf',
        headers: { 'X-Trace-Env': 'qa-v2' },
        endpoints: [{ label: 'Health', method: 'GET', path: '/health', weight: 100 }],
      });
    assert.equal(updateRes.status, 200);
    assert.equal(updateRes.body.data.hasAuthHeader, true);
    assert.equal(updateRes.body.data.headers.Authorization, '[REDACTED]');

    // Redirect-based SSRF on test-connection must be blocked with 403
    const redirectConnRes = await request(app)
      .post(`/api/apps/${createdId}/test-connection`)
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN);
    assert.equal(redirectConnRes.status, 403);
    assert.equal(redirectConnRes.body.error.code, 'RedirectBlockedByPolicy');

    // Revoking allowlist causes POST /api/tests/runs to reject execution with 403 before starting
    delete process.env.PEDP_ALLOWED_PRIVATE_CIDRS;
    const runRes = await request(app)
      .post('/api/tests/runs')
      .set('X-PEDP-Admin-Token', ADMIN_TOKEN)
      .send({
        appId: createdId,
        scenario: 'smoke',
        users: 1,
        duration: 5,
      });
    assert.equal(runRes.status, 403);
    assert.equal(runRes.body.error.code, 'PrivateTargetNotAuthorized');
  });
});
