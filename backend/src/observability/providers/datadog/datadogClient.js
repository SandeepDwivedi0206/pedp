/**
 * PEDP P5 — Hardened Datadog HTTP API Client (Retry, Backoff+Jitter, Timeout, Circuit Breaker)
 *
 * Security controls:
 *   - Strictly allowlisted Datadog site base URLs (never arbitrary user-supplied hosts).
 *   - HTTPS only; TLS verification enforced.
 *   - Redirects strictly disabled (`redirect: 'manual'`, 3xx treated as security error).
 *   - Credentials transmitted EXCLUSIVELY via `DD-API-KEY` and `DD-APPLICATION-KEY` headers
 *     (NEVER in URL query strings, logs, or error messages).
 */

const { resolveDatadogSite, getObservabilityConfig } = require('../../observabilityConfig');
const {
  ObservabilityError,
  ObservabilityValidationError,
  ProviderAuthError,
  ProviderRateLimitError,
  ProviderTimeoutError,
  ProviderCircuitOpenError,
  sanitizeObservabilityMessage,
} = require('../../observabilityErrors');

class CircuitBreaker {
  constructor({ threshold = 5, resetMs = 60000, providerKey = 'datadog' } = {}) {
    this.threshold = Math.max(2, threshold);
    this.resetMs = Math.max(1000, resetMs);
    this.providerKey = providerKey;
    this.state = 'CLOSED';
    this.consecutiveFailures = 0;
    this.openedAt = null;
    this.lastFailureMessage = null;
  }

  canRequest(now = Date.now()) {
    if (this.state === 'CLOSED') return true;
    if (this.state === 'OPEN') {
      if (now - this.openedAt >= this.resetMs) {
        this.state = 'HALF_OPEN';
        return true;
      }
      return false;
    }
    return true; // HALF_OPEN allows probe
  }

  recordSuccess() {
    this.state = 'CLOSED';
    this.consecutiveFailures = 0;
    this.openedAt = null;
    this.lastFailureMessage = null;
  }

  recordFailure(err, now = Date.now()) {
    // 400 validation errors are caller bugs, not provider outages
    if (err instanceof ObservabilityValidationError) return;
    this.consecutiveFailures += 1;
    this.lastFailureMessage = sanitizeObservabilityMessage(err?.message || 'Unknown failure');
    if (this.consecutiveFailures >= this.threshold || this.state === 'HALF_OPEN') {
      this.state = 'OPEN';
      this.openedAt = now;
    }
  }

  getStatus(now = Date.now()) {
    const resetAt = this.state === 'OPEN' && this.openedAt
      ? new Date(this.openedAt + this.resetMs).toISOString()
      : null;
    return {
      state: this.state === 'OPEN' && this.openedAt && now - this.openedAt >= this.resetMs
        ? 'HALF_OPEN'
        : this.state,
      consecutiveFailures: this.consecutiveFailures,
      threshold: this.threshold,
      resetAt,
      lastFailureMessage: this.lastFailureMessage,
    };
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function computeBackoffMs(attempt, baseMs, retryAfterMs = null) {
  if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(10000, retryAfterMs);
  }
  const exp = baseMs * Math.pow(2, attempt);
  const jitter = Math.floor(Math.random() * Math.max(10, Math.round(exp * 0.25)));
  return Math.min(10000, exp + jitter);
}

class DatadogHttpClient {
  constructor({
    providerKey = 'datadog',
    site = 'datadoghq.com',
    apiKey,
    appKey,
    obsConfig = null,
    fetchImpl = null,
    circuitBreaker = null,
  } = {}) {
    const siteInfo = resolveDatadogSite(site);
    if (!siteInfo) {
      throw new ObservabilityValidationError(`Disallowed Datadog site '${site}'`);
    }
    this.providerKey = providerKey;
    this.site = siteInfo.site;
    this.apiBaseUrl = siteInfo.apiBaseUrl;
    this.appBaseUrl = siteInfo.appBaseUrl;
    this._apiKey = apiKey || '';
    this._appKey = appKey || '';
    this.cfg = getObservabilityConfig(obsConfig || {});
    this.fetchImpl = fetchImpl || globalThis.fetch;
    this.circuitBreaker =
      circuitBreaker ||
      new CircuitBreaker({
        threshold: this.cfg.circuitBreakerThreshold,
        resetMs: this.cfg.circuitBreakerResetMs,
        providerKey,
      });
  }

  getCircuitStatus() {
    return this.circuitBreaker.getStatus();
  }

  async request(method, apiPath, { query = null, body = null, timeoutMs = null } = {}) {
    if (!this.circuitBreaker.canRequest()) {
      const st = this.circuitBreaker.getStatus();
      throw new ProviderCircuitOpenError(
        `Datadog circuit breaker is OPEN for '${this.providerKey}' until ${st.resetAt}`,
        { provider: this.providerKey, resetAt: st.resetAt }
      );
    }

    if (!apiPath || !apiPath.startsWith('/api/')) {
      throw new ObservabilityValidationError('Datadog client only permits documented /api/* paths');
    }

    const url = new URL(`${this.apiBaseUrl}${apiPath}`);
    if (url.protocol !== 'https:') {
      throw new ObservabilityValidationError('Datadog requests must use HTTPS');
    }
    if (query && typeof query === 'object') {
      for (const [k, v] of Object.entries(query)) {
        if (v === undefined || v === null || v === '') continue;
        // Defense-in-depth: never allow keys into query string
        if (/api[_-]?key|app(?:lication)?[_-]?key/i.test(k)) {
          throw new ObservabilityValidationError('Credentials must never be passed in query strings');
        }
        url.searchParams.set(k, String(v));
      }
    }

    const effectiveTimeout = timeoutMs || this.cfg.queryTimeoutMs;
    const maxAttempts = this.cfg.retryCount + 1;
    let lastError = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), effectiveTimeout);
      if (typeof timer.unref === 'function') timer.unref();

      try {
        const res = await this.fetchImpl(url.toString(), {
          method,
          headers: {
            Accept: 'application/json',
            ...(body ? { 'Content-Type': 'application/json' } : {}),
            'DD-API-KEY': this._apiKey,
            'DD-APPLICATION-KEY': this._appKey,
            'User-Agent': 'PEDP-Observability/P5',
          },
          body: body ? JSON.stringify(body) : undefined,
          redirect: 'manual',
          signal: controller.signal,
        });

        clearTimeout(timer);

        // Block untrusted HTTP redirects strictly
        if (res.status >= 300 && res.status < 400) {
          const redirectErr = new ObservabilityError(
            `Blocked unexpected HTTP ${res.status} redirect from Datadog endpoint`,
            { statusCode: 502, code: 'PROVIDER_REDIRECT_BLOCKED', provider: this.providerKey }
          );
          this.circuitBreaker.recordFailure(redirectErr);
          throw redirectErr;
        }

        const rawText = typeof res.text === 'function' ? await res.text() : '';
        let parsed = null;
        if (rawText) {
          try {
            parsed = JSON.parse(rawText);
          } catch (_) {
            parsed = { raw: sanitizeObservabilityMessage(rawText.slice(0, 300)) };
          }
        }

        if (res.status === 401 || res.status === 403) {
          const authErr = new ProviderAuthError(
            `Datadog authentication/authorization failed (HTTP ${res.status})`,
            { provider: this.providerKey }
          );
          this.circuitBreaker.recordFailure(authErr);
          throw authErr;
        }

        if (res.status === 429) {
          const retryAfterHdr = res.headers?.get?.('retry-after') || res.headers?.get?.('x-ratelimit-reset');
          const retryAfterSec = Number(retryAfterHdr);
          const retryAfterMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : null;
          const rateErr = new ProviderRateLimitError(
            `Datadog rate limit exceeded (HTTP 429)`,
            { provider: this.providerKey, retryAfterMs }
          );
          lastError = rateErr;
          if (attempt < maxAttempts - 1) {
            await sleep(computeBackoffMs(attempt, this.cfg.retryBaseDelayMs, retryAfterMs));
            continue;
          }
          this.circuitBreaker.recordFailure(rateErr);
          throw rateErr;
        }

        if (res.status === 400) {
          const msg = Array.isArray(parsed?.errors)
            ? parsed.errors.join('; ')
            : parsed?.message || 'Bad request to Datadog API';
          throw new ObservabilityValidationError(`Datadog rejected query (HTTP 400): ${msg}`);
        }

        if (res.status >= 500) {
          const serverErr = new ObservabilityError(
            `Datadog upstream error (HTTP ${res.status})`,
            { statusCode: 502, code: 'PROVIDER_UPSTREAM_ERROR', provider: this.providerKey }
          );
          lastError = serverErr;
          if (attempt < maxAttempts - 1) {
            await sleep(computeBackoffMs(attempt, this.cfg.retryBaseDelayMs));
            continue;
          }
          this.circuitBreaker.recordFailure(serverErr);
          throw serverErr;
        }

        if (!res.ok) {
          const httpErr = new ObservabilityError(
            `Datadog API returned unexpected HTTP ${res.status}`,
            { statusCode: 502, code: 'PROVIDER_HTTP_ERROR', provider: this.providerKey }
          );
          this.circuitBreaker.recordFailure(httpErr);
          throw httpErr;
        }

        this.circuitBreaker.recordSuccess();
        return parsed || {};
      } catch (err) {
        clearTimeout(timer);
        if (err instanceof ObservabilityError) {
          if (!err.retryable || attempt >= maxAttempts - 1) {
            throw err;
          }
          lastError = err;
          continue;
        }

        const isAbort = err?.name === 'AbortError' || /abort|timeout/i.test(String(err?.message || ''));
        const wrapped = isAbort
          ? new ProviderTimeoutError(`Datadog request timed out after ${effectiveTimeout}ms`, {
              provider: this.providerKey,
              timeoutMs: effectiveTimeout,
            })
          : new ObservabilityError(`Datadog network failure: ${err?.message || 'unknown error'}`, {
              statusCode: 502,
              code: 'PROVIDER_NETWORK_ERROR',
              provider: this.providerKey,
            });
        wrapped.retryable = true;
        lastError = wrapped;

        if (attempt < maxAttempts - 1) {
          await sleep(computeBackoffMs(attempt, this.cfg.retryBaseDelayMs));
          continue;
        }
        this.circuitBreaker.recordFailure(wrapped);
        throw wrapped;
      }
    }

    throw lastError || new ObservabilityError('Datadog request failed', { provider: this.providerKey });
  }

  async validateCredentials() {
    return this.request('GET', '/api/v1/validate');
  }

  async queryTimeseriesV1(queryString, fromEpochSec, toEpochSec) {
    return this.request('GET', '/api/v1/query', {
      query: {
        from: Math.floor(fromEpochSec),
        to: Math.ceil(toEpochSec),
        query: queryString,
      },
    });
  }

  async searchSpansV2({ filterQuery, fromIso, toIso, limit = 50 }) {
    return this.request('POST', '/api/v2/spans/events/search', {
      body: {
        data: {
          type: 'search_request',
          attributes: {
            filter: {
              from: fromIso,
              to: toIso,
              query: filterQuery,
            },
            sort: '-timestamp',
            page: {
              limit: Math.min(200, Math.max(1, Number(limit) || 50)),
            },
          },
        },
      },
    });
  }
}

module.exports = {
  CircuitBreaker,
  DatadogHttpClient,
};
