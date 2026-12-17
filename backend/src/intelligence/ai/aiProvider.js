/**
 * PEDP P6 — Vendor-Independent AI Provider Contract & OpenAI-Compatible Adapter
 *
 * Security & Governance Guarantees:
 *   - Advisory text/JSON completion ONLY — zero function/tool calling, zero shell/SQL access.
 *   - Validates outbound host against configured allowlist (prevents SSRF).
 *   - Rejects redirects (`redirect: 'manual'`), never puts API keys in query strings.
 *   - Redacts API keys & tokens from all error messages and logs.
 *   - Bounded timeouts and clean failure propagation for deterministic fallback.
 */

const { AiProviderError, redactSecrets } = require('../intelligenceErrors');

class BaseAiProvider {
  constructor(config = {}) {
    this.providerName = config.providerName || 'base';
    this.model = config.model || '';
  }

  isConfigured() {
    return false;
  }

  // eslint-disable-next-line no-unused-vars
  async completeJson({ systemPrompt, userPrompt, maxTokens = 1400, timeoutMs = 20000 }) {
    throw new AiProviderError('completeJson() must be implemented by AI provider subclass');
  }
}

function validateAiBaseUrl(baseUrl, allowedHosts = []) {
  if (!baseUrl) {
    throw new AiProviderError('AI provider base URL is not configured', {
      statusCode: 503,
      code: 'AI_NOT_CONFIGURED',
    });
  }
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new AiProviderError('Invalid AI provider base URL', {
      statusCode: 400,
      code: 'AI_INVALID_URL',
    });
  }

  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new AiProviderError('AI provider endpoint must use HTTPS (HTTP allowed only for loopback)', {
      statusCode: 400,
      code: 'AI_INSECURE_PROTOCOL',
    });
  }
  if (parsed.search || parsed.username || parsed.password) {
    throw new AiProviderError('AI provider URL must not contain credentials or query strings', {
      statusCode: 400,
      code: 'AI_UNSAFE_URL',
    });
  }
  if (Array.isArray(allowedHosts) && allowedHosts.length > 0 && !allowedHosts.includes(host)) {
    throw new AiProviderError(`AI provider host '${host}' is not in PEDP_AI_ALLOWED_HOSTS`, {
      statusCode: 403,
      code: 'AI_HOST_NOT_ALLOWED',
    });
  }
  return parsed.toString().replace(/\/+$/, '');
}

class OpenAiCompatibleAiProvider extends BaseAiProvider {
  constructor({
    baseUrl = '',
    model = '',
    apiKey = '',
    timeoutMs = 20000,
    allowedHosts = ['api.openai.com', 'api.groq.com', 'api.anthropic.com', 'localhost', '127.0.0.1'],
    fetchImpl = null,
  } = {}) {
    super({ providerName: 'openai_compatible', model });
    this.baseUrl = String(baseUrl || '').trim().replace(/\/+$/, '');
    this.apiKey = String(apiKey || '');
    this.timeoutMs = Number(timeoutMs) || 20000;
    this.allowedHosts = allowedHosts;
    this.fetchImpl = fetchImpl || globalThis.fetch;
  }

  isConfigured() {
    return Boolean(this.baseUrl && this.model);
  }

  async completeJson({ systemPrompt, userPrompt, maxTokens = 1400, timeoutMs = this.timeoutMs } = {}) {
    if (!this.isConfigured()) {
      throw new AiProviderError('AI provider is not configured (missing PEDP_AI_BASE_URL or PEDP_AI_MODEL)', {
        statusCode: 503,
        code: 'AI_NOT_CONFIGURED',
      });
    }

    const safeBase = validateAiBaseUrl(this.baseUrl, this.allowedHosts);
    const url = safeBase.endsWith('/chat/completions') ? safeBase : `${safeBase}/chat/completions`;

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    let response;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          model: this.model,
          temperature: 0,
          max_tokens: maxTokens,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        }),
      });
    } catch (err) {
      const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError' || /timeout|aborted/i.test(err?.message || '');
      throw new AiProviderError(
        redactSecrets(isTimeout ? `AI provider request timed out after ${timeoutMs} ms` : `AI provider network error: ${err.message}`),
        {
          statusCode: isTimeout ? 504 : 502,
          code: isTimeout ? 'AI_TIMEOUT' : 'AI_NETWORK_ERROR',
          retryable: true,
        }
      );
    }

    if (response.status >= 300 && response.status < 400) {
      throw new AiProviderError('AI provider attempted an HTTP redirect which is blocked by security policy', {
        statusCode: 502,
        code: 'AI_REDIRECT_BLOCKED',
      });
    }

    if (response.status === 429) {
      throw new AiProviderError('AI provider rate limited the request (HTTP 429)', {
        statusCode: 429,
        code: 'AI_RATE_LIMITED',
        retryable: true,
      });
    }

    if (response.status === 401 || response.status === 403) {
      throw new AiProviderError(`AI provider authentication failed (HTTP ${response.status})`, {
        statusCode: 502,
        code: 'AI_AUTH_ERROR',
      });
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new AiProviderError(
        redactSecrets(`AI provider returned HTTP ${response.status}: ${errText.slice(0, 200)}`),
        {
          statusCode: 502,
          code: 'AI_UPSTREAM_ERROR',
          retryable: response.status >= 500,
        }
      );
    }

    let payload;
    try {
      payload = await response.json();
    } catch (err) {
      throw new AiProviderError(`AI provider returned unreadable JSON envelope: ${err.message}`, {
        statusCode: 502,
        code: 'AI_INVALID_ENVELOPE',
      });
    }

    const content =
      payload?.choices?.[0]?.message?.content ??
      payload?.output_text ??
      payload?.content?.[0]?.text ??
      null;

    if (typeof content !== 'string' || !content.trim()) {
      throw new AiProviderError('AI provider returned empty completion content', {
        statusCode: 502,
        code: 'AI_EMPTY_RESPONSE',
      });
    }

    return {
      rawText: content.trim(),
      model: payload?.model || this.model,
      provider: this.providerName,
      usage: payload?.usage || null,
    };
  }
}

module.exports = {
  BaseAiProvider,
  OpenAiCompatibleAiProvider,
  validateAiBaseUrl,
};
