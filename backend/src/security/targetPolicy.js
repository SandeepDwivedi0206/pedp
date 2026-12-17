/**
 * PEDP Target Authorization & SSRF Defense Policy (P1)
 *
 * Enforces:
 *   1. Deny-by-default target authorization via environment-specific allowlists.
 *   2. Unconditional blocking of cloud metadata, link-local, multicast, unspecified,
 *      and reserved IP ranges (both IPv4 and IPv6, including IPv4-mapped IPv6).
 *   3. Controlled private-network testing: private/RFC1918/loopback targets are
 *      blocked by default, but explicitly authorized QA/staging private networks
 *      are permitted via PEDP_ALLOWED_PRIVATE_CIDRS or
 *      (PEDP_ALLOW_PRIVATE_TARGETS=true + PEDP_ALLOWED_TARGET_HOSTS).
 *   4. DNS-pinned HTTP/HTTPS requests (prevents TOCTOU DNS rebinding).
 *   5. Redirect suppression (prevents 3xx redirect-based SSRF bypasses).
 *   6. Secret redaction in error messages.
 */

const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');
const { AppError, ValidationError } = require('../utils/errors');

const ALWAYS_BLOCKED_HOSTNAMES = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
  'instance-data',
  'instance-data.ec2.internal',
]);

const INTERNAL_INFRA_HOSTNAMES = new Set([
  'postgres',
  'pedp-postgres',
  'redis',
  'pedp-redis',
  'datadog-agent',
  'pedp-datadog-agent',
]);

const BLOCKED_INFRA_PORTS = new Set([
  22, 23, 25, 110, 143, 445, 3306, 5432, 6379, 8125, 8126, 9200, 11211, 27017,
]);

// ---------------------------------------------------------------------------
// Secret redaction helper (prevents credential leakage in logs/errors)
// ---------------------------------------------------------------------------
function redactSensitiveText(input) {
  let text = String(input ?? '');
  // Redact URL embedded credentials: scheme://user:pass@host
  text = text.replace(/([a-z][a-z0-9+.-]*:\/\/)([^@\s/]+)@/gi, '$1[REDACTED]@');
  // Redact Bearer / Basic / Token / API key patterns
  text = text.replace(/(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '$1 [REDACTED]');
  text = text.replace(
    /((?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*)(["']?)[^\s,"'&;]+\2/gi,
    '$1[REDACTED]'
  );
  return text;
}

// ---------------------------------------------------------------------------
// IP & CIDR utilities (IPv4 + IPv6 + IPv4-mapped IPv6)
// ---------------------------------------------------------------------------
function ipv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const octet = Number.parseInt(part, 10);
    if (octet < 0 || octet > 255) return null;
    num = (num << 8) | octet;
  }
  return num >>> 0;
}

function expandIpv6(ip) {
  const clean = ip.toLowerCase().split('%')[0];
  if (clean.includes('.')) {
    // Handle IPv4-embedded IPv6 such as ::ffff:127.0.0.1
    const lastColon = clean.lastIndexOf(':');
    const ipv4Part = clean.slice(lastColon + 1);
    const v4Int = ipv4ToInt(ipv4Part);
    if (v4Int === null) return null;
    const hi = ((v4Int >>> 16) & 0xffff).toString(16);
    const lo = (v4Int & 0xffff).toString(16);
    return expandIpv6(`${clean.slice(0, lastColon)}:${hi}:${lo}`);
  }

  const sides = clean.split('::');
  if (sides.length > 2) return null;

  const left = sides[0] ? sides[0].split(':') : [];
  const right = sides.length === 2 && sides[1] ? sides[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (sides.length === 1 && missing !== 0)) return null;

  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;

  let value = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    value = (value << 16n) | BigInt(Number.parseInt(g, 16));
  }
  return value;
}

/**
 * If an IPv6 address is IPv4-mapped (::ffff:0:0/96), unwrap to dotted IPv4 string.
 */
function unwrapMappedIpv4(ip) {
  if (net.isIP(ip) !== 6) return ip;
  const v6 = expandIpv6(ip);
  if (v6 === null) return ip;
  const prefix = v6 >> 32n;
  if (prefix === 0xffffn) {
    const v4 = Number(v6 & 0xffffffffn);
    return [
      (v4 >>> 24) & 0xff,
      (v4 >>> 16) & 0xff,
      (v4 >>> 8) & 0xff,
      v4 & 0xff,
    ].join('.');
  }
  return ip;
}

function ipInCidr(rawIp, cidr) {
  const ip = unwrapMappedIpv4(String(rawIp || '').trim());
  const trimmed = String(cidr || '').trim();
  const [rawNet, rawPrefix] = trimmed.split('/');
  if (!rawNet) return false;

  const ipVer = net.isIP(ip);
  const netIp = unwrapMappedIpv4(rawNet);
  const netVer = net.isIP(netIp);
  if (ipVer === 0 || netVer === 0 || ipVer !== netVer) return false;

  if (ipVer === 4) {
    const prefix = rawPrefix === undefined ? 32 : Number.parseInt(rawPrefix, 10);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
    const ipInt = ipv4ToInt(ip);
    const netInt = ipv4ToInt(netIp);
    if (ipInt === null || netInt === null) return false;
    if (prefix === 0) return true;
    const mask = (~0 << (32 - prefix)) >>> 0;
    return (ipInt & mask) === (netInt & mask);
  }

  const prefix = rawPrefix === undefined ? 128 : Number.parseInt(rawPrefix, 10);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return false;
  const ipBig = expandIpv6(ip);
  const netBig = expandIpv6(netIp);
  if (ipBig === null || netBig === null) return false;
  if (prefix === 0) return true;
  const shift = BigInt(128 - prefix);
  return (ipBig >> shift) === (netBig >> shift);
}

const ALWAYS_BLOCKED_CIDRS = [
  '0.0.0.0/8',       // Unspecified / "this" network
  '169.254.0.0/16',  // Link-local & AWS/GCP/Azure IMDS
  '224.0.0.0/4',     // Multicast
  '240.0.0.0/4',     // Reserved & broadcast
  '::/128',          // IPv6 unspecified
  'fe80::/10',       // IPv6 link-local
  'ff00::/8',        // IPv6 multicast
  'fd00:ec2::254/128', // AWS IPv6 IMDS
];

const PRIVATE_OR_LOOPBACK_CIDRS = [
  '127.0.0.0/8',     // IPv4 loopback
  '10.0.0.0/8',      // RFC 1918
  '172.16.0.0/12',   // RFC 1918
  '192.168.0.0/16',  // RFC 1918
  '100.64.0.0/10',   // RFC 6598 CGNAT
  '::1/128',         // IPv6 loopback
  'fc00::/7',        // IPv6 ULA
];

function isAlwaysBlockedIp(rawIp) {
  const ip = unwrapMappedIpv4(rawIp);
  if (net.isIP(ip) === 0) return true;
  return ALWAYS_BLOCKED_CIDRS.some((cidr) => ipInCidr(ip, cidr));
}

function isPrivateOrLoopbackIp(rawIp) {
  const ip = unwrapMappedIpv4(rawIp);
  if (net.isIP(ip) === 0) return false;
  return PRIVATE_OR_LOOPBACK_CIDRS.some((cidr) => ipInCidr(ip, cidr));
}

// ---------------------------------------------------------------------------
// Policy configuration loader (reads current process.env so overrides take effect)
// ---------------------------------------------------------------------------
function parseCsvList(val) {
  if (Array.isArray(val)) {
    return val.map((s) => String(s || '').trim()).filter(Boolean);
  }
  if (!val) return [];
  return String(val)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function loadPolicyConfig(overrides = {}) {
  const env = overrides.env || process.env;
  const allowedHosts =
    overrides.allowedHosts !== undefined
      ? parseCsvList(overrides.allowedHosts)
      : parseCsvList(env.PEDP_ALLOWED_TARGET_HOSTS);

  const allowedPrivateCidrs =
    overrides.allowedPrivateCidrs !== undefined
      ? parseCsvList(overrides.allowedPrivateCidrs)
      : parseCsvList(env.PEDP_ALLOWED_PRIVATE_CIDRS);

  const allowPrivateTargets =
    overrides.allowPrivateTargets !== undefined
      ? Boolean(overrides.allowPrivateTargets)
      : String(env.PEDP_ALLOW_PRIVATE_TARGETS || 'false').toLowerCase() === 'true';

  const allowedPorts =
    overrides.allowedPorts !== undefined
      ? parseCsvList(overrides.allowedPorts).map((p) => Number.parseInt(p, 10)).filter(Number.isInteger)
      : parseCsvList(env.PEDP_ALLOWED_TARGET_PORTS).map((p) => Number.parseInt(p, 10)).filter(Number.isInteger);

  return {
    allowedHosts,
    allowedPrivateCidrs,
    allowPrivateTargets,
    allowedPorts,
  };
}

function normalizeHostname(hostname) {
  return String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

function matchesHostRule(hostname, rule) {
  const host = normalizeHostname(hostname);
  const pattern = normalizeHostname(rule);
  if (!host || !pattern) return false;

  // Reject overly broad catch-all wildcards
  if (pattern === '*' || pattern === '*.*') return false;

  // Exact match (hostname or literal IP)
  if (host === pattern) return true;

  // Wildcard subdomain rule: *.staging.internal
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(1); // ".staging.internal"
    return host.endsWith(suffix) && host.length > suffix.length;
  }

  // CIDR rule matched against literal IP hostname
  if (pattern.includes('/') && net.isIP(host) !== 0) {
    return ipInCidr(host, pattern);
  }

  return false;
}

function isHostnameExplicitlyAllowed(hostname, policy) {
  return policy.allowedHosts.some((rule) => matchesHostRule(hostname, rule));
}

function isIpAuthorizedForPrivateAccess(ip, hostname, policy) {
  // Explicit private CIDR match authorizes this private IP
  if (policy.allowedPrivateCidrs.some((cidr) => ipInCidr(ip, cidr))) {
    return true;
  }
  // Or explicit opt-in flag combined with an explicit hostname allowlist rule
  if (policy.allowPrivateTargets && isHostnameExplicitlyAllowed(hostname, policy)) {
    return true;
  }
  return false;
}

function getEffectivePort(parsedUrl) {
  if (parsedUrl.port) return Number.parseInt(parsedUrl.port, 10);
  return parsedUrl.protocol === 'https:' ? 443 : 80;
}

/**
 * Synchronous static URL & allowlist policy check (safe for registration & request validation).
 * Throws ValidationError (400) for syntax/protocol violations and AppError (403) for policy denials.
 */
function validateTargetUrl(rawUrl, options = {}) {
  const isBuiltIn = Boolean(options.isBuiltIn);
  const policy = loadPolicyConfig(options.policy);

  let parsedUrl;
  try {
    parsedUrl = new URL(String(rawUrl || '').trim());
  } catch (_err) {
    throw new ValidationError('Target URL must be a valid HTTP or HTTPS URL');
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new ValidationError('Target URL must use http:// or https:// protocol');
  }

  if (parsedUrl.username || parsedUrl.password) {
    throw new ValidationError('Target URL must not contain embedded credentials');
  }

  const hostname = normalizeHostname(parsedUrl.hostname);
  if (!hostname) {
    throw new ValidationError('Target URL must include a valid hostname');
  }

  if (ALWAYS_BLOCKED_HOSTNAMES.has(hostname)) {
    throw new AppError(
      `Target host '${hostname}' is blocked by PEDP security policy`,
      403,
      'TargetBlockedByPolicy'
    );
  }

  const port = getEffectivePort(parsedUrl);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ValidationError('Target URL port is invalid');
  }

  if (isBuiltIn) {
    return { parsedUrl, hostname, port, policy };
  }

  if (INTERNAL_INFRA_HOSTNAMES.has(hostname) && !isHostnameExplicitlyAllowed(hostname, policy)) {
    throw new AppError(
      `Internal infrastructure host '${hostname}' is not permitted as a load-test target`,
      403,
      'TargetBlockedByPolicy'
    );
  }

  if (policy.allowedPorts.length > 0) {
    if (!policy.allowedPorts.includes(port)) {
      throw new AppError(
        `Target port ${port} is not in PEDP_ALLOWED_TARGET_PORTS`,
        403,
        'TargetPortNotAuthorized'
      );
    }
  } else if (BLOCKED_INFRA_PORTS.has(port)) {
    throw new AppError(
      `Target port ${port} is blocked by PEDP security policy`,
      403,
      'TargetPortNotAuthorized'
    );
  }

  const ipVer = net.isIP(hostname);
  if (ipVer !== 0) {
    if (isAlwaysBlockedIp(hostname)) {
      throw new AppError(
        `Target IP '${hostname}' falls in an unconditionally blocked range`,
        403,
        'TargetBlockedByPolicy'
      );
    }
    if (isPrivateOrLoopbackIp(hostname)) {
      if (!isIpAuthorizedForPrivateAccess(hostname, hostname, policy)) {
        throw new AppError(
          `Private/loopback target '${hostname}' requires explicit authorization via PEDP_ALLOWED_PRIVATE_CIDRS or PEDP_ALLOW_PRIVATE_TARGETS + PEDP_ALLOWED_TARGET_HOSTS`,
          403,
          'PrivateTargetNotAuthorized'
        );
      }
      return { parsedUrl, hostname, port, policy };
    }
    // Public literal IP still requires explicit allowlist entry
    if (!isHostnameExplicitlyAllowed(hostname, policy)) {
      throw new AppError(
        `Target '${hostname}' is not in PEDP_ALLOWED_TARGET_HOSTS`,
        403,
        'TargetNotAuthorized'
      );
    }
    return { parsedUrl, hostname, port, policy };
  }

  // Hostname: must match explicit allowlist
  if (!isHostnameExplicitlyAllowed(hostname, policy)) {
    throw new AppError(
      `Target host '${hostname}' is not authorized. Add it to PEDP_ALLOWED_TARGET_HOSTS to permit testing.`,
      403,
      'TargetNotAuthorized'
    );
  }

  return { parsedUrl, hostname, port, policy };
}

function defaultDnsLookupAll(hostname) {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

/**
 * Full async DNS resolution & IP authorization check.
 * Inspects EVERY resolved A/AAAA record to block DNS rebinding & split-horizon attacks,
 * and returns a pinned IP address + family to bind the outbound socket directly.
 */
async function resolveAndAuthorizeTarget(rawUrl, options = {}) {
  const isBuiltIn = Boolean(options.isBuiltIn);
  const { parsedUrl, hostname, port, policy } = validateTargetUrl(rawUrl, options);
  const dnsLookup = options.dnsLookup || defaultDnsLookupAll;

  const literalVer = net.isIP(hostname);
  let records;
  if (literalVer !== 0) {
    records = [{ address: hostname, family: literalVer }];
  } else {
    try {
      records = await dnsLookup(hostname);
    } catch (err) {
      throw new AppError(
        `Unable to resolve target host '${hostname}': ${err.code || err.message}`,
        502,
        'TargetDnsResolutionFailed'
      );
    }
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new AppError(
      `DNS lookup returned no addresses for '${hostname}'`,
      502,
      'TargetDnsResolutionFailed'
    );
  }

  for (const rec of records) {
    const addr = String(rec.address || '').trim();
    if (!addr || net.isIP(addr) === 0) {
      throw new AppError(`Invalid resolved IP address for '${hostname}'`, 403, 'TargetBlockedByPolicy');
    }

    if (isAlwaysBlockedIp(addr)) {
      throw new AppError(
        `Target '${hostname}' resolved to unconditionally blocked address`,
        403,
        'TargetBlockedByPolicy'
      );
    }

    if (!isBuiltIn && isPrivateOrLoopbackIp(addr)) {
      if (!isIpAuthorizedForPrivateAccess(addr, hostname, policy)) {
        throw new AppError(
          `Target '${hostname}' resolved to an unauthorized private/loopback network address`,
          403,
          'PrivateTargetNotAuthorized'
        );
      }
    }
  }

  const pinned = records[0];
  return {
    parsedUrl,
    hostname,
    port,
    pinnedIp: pinned.address,
    pinnedFamily: pinned.family || net.isIP(pinned.address),
  };
}

/**
 * DNS-pinned, redirect-blocking HTTP/HTTPS request client.
 * - Performs DNS lookup & IP authorization ONCE, then pins the socket via custom `lookup`.
 * - Never follows HTTP 3xx redirects (explicitly rejects redirect-based SSRF).
 * - Sanitizes errors so credentials are never leaked.
 */
async function authorizedFetch(rawUrl, fetchOptions = {}, policyOptions = {}) {
  const { parsedUrl, hostname, port, pinnedIp, pinnedFamily } = await resolveAndAuthorizeTarget(
    rawUrl,
    policyOptions
  );

  const method = String(fetchOptions.method || 'GET').toUpperCase();
  const headers = { ...(fetchOptions.headers || {}) };
  const body = fetchOptions.body !== undefined && fetchOptions.body !== null ? String(fetchOptions.body) : null;
  const timeoutMs = Number.isFinite(Number(fetchOptions.timeoutMs)) ? Number(fetchOptions.timeoutMs) : 15000;
  const signal = fetchOptions.signal;
  const allowRedirects = false; // Explicitly non-configurable: never follow redirects

  if (body !== null && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
    headers['Content-Length'] = Buffer.byteLength(body);
  }
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'host')) {
    headers.Host = parsedUrl.host;
  }

  const transport = parsedUrl.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = new Error('Request aborted');
      abortErr.name = 'AbortError';
      reject(abortErr);
      return;
    }

    const reqOptions = {
      protocol: parsedUrl.protocol,
      hostname,
      port,
      method,
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      headers,
      // Pin DNS to the exact verified IP address to defeat DNS rebinding
      lookup: (_reqHost, lookupOpts, cb) => {
        if (typeof lookupOpts === 'function') {
          lookupOpts(null, pinnedIp, pinnedFamily);
          return;
        }
        if (lookupOpts && lookupOpts.all) {
          cb(null, [{ address: pinnedIp, family: pinnedFamily }]);
          return;
        }
        cb(null, pinnedIp, pinnedFamily);
      },
      ...(parsedUrl.protocol === 'https:' ? { servername: hostname } : {}),
    };

    let settled = false;
    const finish = (err, resObj) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      if (err) reject(err);
      else resolve(resObj);
    };

    const req = transport.request(reqOptions, (res) => {
      const status = res.statusCode || 0;

      // Explicitly block HTTP 3xx redirects to prevent redirect-based SSRF
      if (!allowRedirects && status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        finish(
          new AppError(
            `Target responded with HTTP ${status} redirect, which is blocked by PEDP SSRF policy`,
            403,
            'RedirectBlockedByPolicy'
          )
        );
        return;
      }

      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const textBody = buf.toString('utf8');
        finish(null, {
          status,
          ok: status >= 200 && status < 300,
          headers: res.headers,
          bytes: buf.length,
          text: async () => textBody,
          json: async () => JSON.parse(textBody),
        });
      });
      res.on('error', (err) => {
        finish(new Error(redactSensitiveText(err.message)));
      });
    });

    const onAbort = () => {
      const abortErr = new Error('Request aborted');
      abortErr.name = 'AbortError';
      req.destroy(abortErr);
      finish(abortErr);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      const timeoutErr = new Error(`Connection timed out after ${timeoutMs}ms`);
      timeoutErr.name = 'AbortError';
      req.destroy(timeoutErr);
      finish(timeoutErr);
    }, timeoutMs);

    req.on('error', (err) => {
      if (err.name === 'AbortError') {
        finish(err);
        return;
      }
      finish(new Error(redactSensitiveText(err.message)));
    });

    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

module.exports = {
  ALWAYS_BLOCKED_HOSTNAMES,
  INTERNAL_INFRA_HOSTNAMES,
  BLOCKED_INFRA_PORTS,
  redactSensitiveText,
  ipInCidr,
  unwrapMappedIpv4,
  isAlwaysBlockedIp,
  isPrivateOrLoopbackIp,
  loadPolicyConfig,
  validateTargetUrl,
  resolveAndAuthorizeTarget,
  authorizedFetch,
};
