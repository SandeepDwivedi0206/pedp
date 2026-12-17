const http = require('http');
const https = require('https');
const net = require('net');
const { URL } = require('url');
const {
  resolveAndAuthorizeTarget,
  redactSensitiveText,
} = require('../security/targetPolicy');

const MAX_BLOCKED_LOG = 50;

function normalizePort(protocol, rawPort) {
  if (rawPort) {
    const parsed = Number.parseInt(rawPort, 10);
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) return parsed;
  }
  return protocol === 'https:' ? 443 : 80;
}

function parseConnectAuthority(authority) {
  const raw = String(authority || '').trim();
  if (!raw) return null;

  // Handle IPv6 literal [::1]:443 or hostname:443
  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']');
    if (closeIdx === -1) return null;
    const host = raw.slice(1, closeIdx);
    const rest = raw.slice(closeIdx + 1);
    const port = rest.startsWith(':') ? Number.parseInt(rest.slice(1), 10) : 443;
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { hostname: host, port };
  }

  const colonIdx = raw.lastIndexOf(':');
  if (colonIdx === -1) {
    return { hostname: raw, port: 443 };
  }
  const host = raw.slice(0, colonIdx);
  const port = Number.parseInt(raw.slice(colonIdx + 1), 10);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { hostname: host, port };
}

function stripHopByHopHeaders(headers = {}) {
  const out = {};
  const skip = new Set([
    'proxy-connection',
    'proxy-authorization',
    'proxy-authenticate',
    'keep-alive',
    'te',
    'trailer',
    'upgrade',
  ]);
  for (const [key, value] of Object.entries(headers)) {
    if (skip.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Ephemeral Per-Run Authorizing Egress Proxy for Apache JMeter.
 *
 * Closes the security gap between Node.js pre-launch validation and JMeter's JVM
 * network sockets:
 *   1. Binds strictly to 127.0.0.1:0 (ephemeral loopback port).
 *   2. Enforces single-target scope (JMeter can only connect to this run's authorized host:port).
 *   3. Re-runs P1 `resolveAndAuthorizeTarget()` on EVERY HTTP request and HTTPS CONNECT
 *      tunnel and pins the TCP socket directly to the validated IP (defeating TTL=0 DNS rebinding).
 *   4. Blocks HTTP 3xx redirects at the proxy layer to prevent redirect-based SSRF.
 *   5. Shuts down and destroys all sockets cleanly when the run finishes or is cancelled.
 */
async function startAuthorizingEgressProxy({
  allowedTargetUrl,
  isBuiltIn = false,
  dnsLookup,
  blockRedirects = true,
  upstreamTimeoutMs = 20000,
}) {
  const allowedParsed = new URL(allowedTargetUrl);
  const allowedHost = allowedParsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const allowedPort = normalizePort(allowedParsed.protocol, allowedParsed.port);
  const allowedProtocol = allowedParsed.protocol;

  const stats = {
    totalForwarded: 0,
    totalBlocked: 0,
    blockedAttempts: [],
  };

  const activeSockets = new Set();

  function recordBlocked(kind, target, code, reason) {
    stats.totalBlocked += 1;
    if (stats.blockedAttempts.length < MAX_BLOCKED_LOG) {
      stats.blockedAttempts.push({
        at: new Date().toISOString(),
        kind,
        target: redactSensitiveText(String(target || '')),
        code: code || 'EgressBlocked',
        reason: redactSensitiveText(String(reason || 'Blocked by PEDP egress policy')),
      });
    }
  }

  function isWithinRunScope(parsedUrl) {
    const reqHost = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const reqPort = normalizePort(parsedUrl.protocol, parsedUrl.port);
    return reqHost === allowedHost && reqPort === allowedPort && parsedUrl.protocol === allowedProtocol;
  }

  const server = http.createServer(async (clientReq, clientRes) => {
    const rawUrl = clientReq.url || '';
    let targetUrl;
    try {
      if (/^https?:\/\//i.test(rawUrl)) {
        targetUrl = new URL(rawUrl);
      } else if (clientReq.headers.host) {
        targetUrl = new URL(rawUrl, `${allowedProtocol}//${clientReq.headers.host}`);
      } else {
        throw new Error('Missing absolute URL or Host header in proxy request');
      }
    } catch (err) {
      recordBlocked('HTTP', rawUrl, 'InvalidProxyTarget', err.message);
      clientRes.writeHead(400, { 'Content-Type': 'application/json' });
      clientRes.end(JSON.stringify({ error: 'InvalidProxyTarget', message: 'Invalid proxy request URL' }));
      return;
    }

    if (!isWithinRunScope(targetUrl)) {
      const reason = `Egress destination '${targetUrl.origin}' is outside this run's authorized target scope '${allowedParsed.origin}'`;
      recordBlocked('HTTP', targetUrl.origin, 'TargetScopeViolation', reason);
      clientRes.writeHead(403, { 'Content-Type': 'application/json' });
      clientRes.end(JSON.stringify({ error: 'TargetScopeViolation', message: reason }));
      return;
    }

    let auth;
    try {
      auth = await resolveAndAuthorizeTarget(targetUrl.toString(), {
        isBuiltIn,
        dnsLookup,
      });
    } catch (err) {
      recordBlocked('HTTP', targetUrl.origin, err.code || 'TargetBlockedByPolicy', err.message);
      clientRes.writeHead(err.statusCode || 403, { 'Content-Type': 'application/json' });
      clientRes.end(
        JSON.stringify({
          error: err.code || 'TargetBlockedByPolicy',
          message: redactSensitiveText(err.message),
        })
      );
      return;
    }

    const transport = targetUrl.protocol === 'https:' ? https : http;
    const pinnedLookup = (_hostname, lookupOpts, callback) => {
      if (typeof lookupOpts === 'function') {
        return lookupOpts(null, auth.pinnedIp, auth.pinnedFamily);
      }
      if (lookupOpts && lookupOpts.all) {
        return callback(null, [{ address: auth.pinnedIp, family: auth.pinnedFamily }]);
      }
      return callback(null, auth.pinnedIp, auth.pinnedFamily);
    };

    const upstreamHeaders = stripHopByHopHeaders(clientReq.headers);
    upstreamHeaders.host = targetUrl.host;

    const upstreamReq = transport.request(
      {
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname,
        port: auth.port,
        method: clientReq.method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers: upstreamHeaders,
        lookup: pinnedLookup,
        timeout: upstreamTimeoutMs,
        ...(targetUrl.protocol === 'https:' ? { servername: targetUrl.hostname } : {}),
      },
      (upstreamRes) => {
        const status = upstreamRes.statusCode || 502;
        if (blockRedirects && status >= 300 && status < 400 && upstreamRes.headers.location) {
          upstreamRes.resume();
          const reason = `Target responded with HTTP ${status} redirect, blocked by PEDP egress proxy`;
          recordBlocked('HTTP_REDIRECT', targetUrl.origin, 'RedirectBlockedByPolicy', reason);
          if (!clientRes.headersSent) {
            clientRes.writeHead(403, { 'Content-Type': 'application/json' });
            clientRes.end(JSON.stringify({ error: 'RedirectBlockedByPolicy', message: reason }));
          }
          return;
        }

        stats.totalForwarded += 1;
        clientRes.writeHead(status, upstreamRes.headers);
        upstreamRes.pipe(clientRes);
      }
    );

    upstreamReq.on('timeout', () => {
      upstreamReq.destroy(new Error('Upstream target timed out'));
    });

    upstreamReq.on('error', (err) => {
      if (!clientRes.headersSent) {
        clientRes.writeHead(502, { 'Content-Type': 'application/json' });
        clientRes.end(
          JSON.stringify({
            error: 'UpstreamProxyError',
            message: redactSensitiveText(err.message),
          })
        );
      } else {
        clientRes.destroy();
      }
    });

    clientReq.pipe(upstreamReq);
  });

  // HTTPS CONNECT tunneling — enforces target scope + fresh P1 DNS check + pinned IP socket!
  server.on('connect', async (req, clientSocket, head) => {
    activeSockets.add(clientSocket);
    clientSocket.once('close', () => activeSockets.delete(clientSocket));

    const parsedAuth = parseConnectAuthority(req.url);
    if (!parsedAuth) {
      recordBlocked('CONNECT', req.url, 'InvalidConnectAuthority', 'Malformed CONNECT host:port');
      clientSocket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    const hostFormatted = parsedAuth.hostname.includes(':')
      ? `[${parsedAuth.hostname}]`
      : parsedAuth.hostname;
    const connectUrl = new URL(`https://${hostFormatted}:${parsedAuth.port}/`);

    if (
      parsedAuth.hostname.toLowerCase() !== allowedHost ||
      parsedAuth.port !== allowedPort ||
      allowedProtocol !== 'https:'
    ) {
      const reason = `HTTPS CONNECT destination '${req.url}' is outside authorized target scope '${allowedParsed.origin}'`;
      recordBlocked('CONNECT', req.url, 'TargetScopeViolation', reason);
      clientSocket.write(
        'HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nBlocked by PEDP Egress Policy\n'
      );
      clientSocket.destroy();
      return;
    }

    let auth;
    try {
      auth = await resolveAndAuthorizeTarget(connectUrl.toString(), {
        isBuiltIn,
        dnsLookup,
      });
    } catch (err) {
      recordBlocked('CONNECT', req.url, err.code || 'TargetBlockedByPolicy', err.message);
      clientSocket.write(
        'HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nBlocked by PEDP Egress Policy\n'
      );
      clientSocket.destroy();
      return;
    }

    const upstreamSocket = net.connect(
      {
        host: auth.pinnedIp,
        port: auth.port,
        family: auth.pinnedFamily,
      },
      () => {
        stats.totalForwarded += 1;
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length > 0) {
          upstreamSocket.write(head);
        }
        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
      }
    );

    activeSockets.add(upstreamSocket);
    upstreamSocket.once('close', () => activeSockets.delete(upstreamSocket));
    upstreamSocket.setTimeout(upstreamTimeoutMs, () => upstreamSocket.destroy());

    upstreamSocket.on('error', () => {
      if (!clientSocket.destroyed) {
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        clientSocket.destroy();
      }
    });

    clientSocket.on('error', () => {
      upstreamSocket.destroy();
    });
  });

  server.on('connection', (socket) => {
    activeSockets.add(socket);
    socket.once('close', () => activeSockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  let closed = false;

  const close = () => {
    if (closed) return Promise.resolve();
    closed = true;
    for (const sock of activeSockets) {
      try {
        sock.destroy();
      } catch (_) {
        // Ignore socket teardown error
      }
    }
    activeSockets.clear();
    return new Promise((resolve) => {
      server.close(() => resolve());
    });
  };

  return {
    host: '127.0.0.1',
    port: address.port,
    getStats: () => ({
      enforced: true,
      proxyMode: 'ephemeral-dns-pinned',
      totalForwarded: stats.totalForwarded,
      totalBlocked: stats.totalBlocked,
      blockedAttempts: [...stats.blockedAttempts],
    }),
    close,
  };
}

module.exports = {
  startAuthorizingEgressProxy,
  parseConnectAuthority,
};
