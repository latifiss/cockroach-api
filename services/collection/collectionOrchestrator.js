const { mapWithConcurrency } = require('./limitConcurrency');

const RETRYABLE_NETWORK_CODES = new Set([
  'SOURCE_TIMEOUT', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED',
  'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
]);

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function withTimeout(promise, timeoutMs, sourceId) {
  let timeout;
  const timeoutPromise = new Promise((_, reject) => {
    timeout = setTimeout(() => {
      const error = new Error('Source ' + sourceId + ' exceeded ' + timeoutMs + 'ms timeout');
      error.code = 'SOURCE_TIMEOUT';
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timeout));
}

function getHttpStatus(error) {
  const directStatus = Number(error?.status || error?.response?.status);
  if (directStatus >= 100 && directStatus <= 599) return directStatus;
  const codeStatus = String(error?.code || '').match(/(?:HTTP_)?([45]\d{2})/i)?.[1];
  if (codeStatus) return Number(codeStatus);
  return Number(String(error?.message || '').match(/\b(?:HTTP\s*)?(4\d{2}|5\d{2})\b/i)?.[1]) || null;
}

function isRetryableSourceError(error) {
  const status = getHttpStatus(error);
  if (status) return status === 408 || status === 425 || status === 429 || status >= 500;
  return RETRYABLE_NETWORK_CODES.has(String(error?.code || '').toUpperCase());
}

function getRetryDelay(error, attempt, baseDelayMs) {
  const retryAfter = error?.response?.headers?.['retry-after'] || error?.headers?.['retry-after'];
  if (retryAfter !== undefined) {
    const seconds = Number(retryAfter);
    const retryAt = Number.isFinite(seconds) ? Date.now() + seconds * 1000 : new Date(retryAfter).getTime();
    if (Number.isFinite(retryAt)) return Math.max(0, Math.min(60000, retryAt - Date.now()));
  }
  const exponentialDelay = Math.min(60000, baseDelayMs * (2 ** attempt));
  return Math.round(exponentialDelay * (0.5 + Math.random() * 0.5));
}

function sanitizeErrorMessage(value) {
  return String(value)
    .replace(/https?:\\/\\/[^\\s'\"<>]+/gi, (candidate) => {
      try {
        const url = new URL(candidate);
        url.username = '';
        url.password = '';
        url.search = '';
        url.hash = '';
        return url.toString();
      } catch {
        return '[redacted URL]';
      }
    })
    .replace(/(authorization\\s*[:=]\\s*bearer\\s+)[^\\s,;]+/gi, '$1[redacted]')
    .replace(/((?:api[_-]?key|access[_-]?token|password|secret)\\s*[=:]\\s*)[^\\s&;,]+/gi, '$1[redacted]');
}

function normalizeSourceError(error) {
  const rawMessage = typeof error === 'string' ? error : error?.message || 'Source collection failed';
  const message = sanitizeErrorMessage(rawMessage);
  const status = getHttpStatus(error);
  return { name: error?.name || 'Error', code: error?.code || (status ? 'HTTP_' + status : 'SOURCE_FETCH_FAILED'), message };
}

function getSourceMetadata(source, payload = {}) {
  const publisherId = String(source.publisher_id ?? payload.publisher_id ?? payload.source_id ?? '').trim() || null;
  return {
    source_id: publisherId || source.id,
    publisher_id: publisherId,
    collector_id: source.id,
    source_name: source.name || payload.source_name || source.id,
    domain_url: source.domain_url || payload.domain_url || '',
    source_category: source.source_category || payload.source_category || 'News',
    source_tags: source.source_tags?.length ? source.source_tags : payload.source_tags || [],
    source_origin: source.source_origin || payload.source_origin || '',
    source_credibility: source.source_credibility ?? payload.source_credibility ?? null,
  };
}

async function executeSource(source, options) {
  const startedAt = new Date();
  const started = Date.now();
  const metadata = getSourceMetadata(source);
  let lastError;
  let attempts = 0;

  for (let attempt = 0; attempt <= options.retryAttempts; attempt += 1) {
    attempts = attempt + 1;
    try {
      const payload = await withTimeout(Promise.resolve().then(() => source.fetch()), options.timeoutMs, source.id);
      const sourcePayload = payload && typeof payload === 'object' ? payload : {};
      if (sourcePayload.error) {
        const returnedError = sourcePayload.error;
        throw Object.assign(
          new Error(typeof returnedError === 'string' ? returnedError : returnedError.message || 'Source collection failed'),
          typeof returnedError === 'object' ? returnedError : {}
        );
      }
      const articles = Array.isArray(sourcePayload.articles) ? sourcePayload.articles : [];
      const resolvedMetadata = getSourceMetadata(source, sourcePayload);
      return {
        sourceId: source.id,
        publisherId: resolvedMetadata.publisher_id,
        sourceName: source.name || sourcePayload.source_name || source.id,
        ...resolvedMetadata,
        status: 'succeeded',
        attempts,
        startedAt,
        completedAt: new Date(),
        durationMs: Date.now() - started,
        articleCount: articles.length,
        source: {
          ...sourcePayload,
          ...resolvedMetadata,
          collector_id: source.id,
          source_name: source.name || sourcePayload.source_name || source.id,
          source_link: sourcePayload.source_link || sourcePayload.sourceLink || '',
        },
        articles,
        error: null,
        processingError: null,
      };
    } catch (error) {
      lastError = error;
      if (attempt >= options.retryAttempts || !isRetryableSourceError(error)) break;
      await delay(getRetryDelay(error, attempt, options.retryDelayMs));
    }
  }

  return {
    sourceId: source.id,
    publisherId: source.publisher_id,
    sourceName: source.name || source.id,
    ...metadata,
    status: 'failed',
    attempts,
    startedAt,
    completedAt: new Date(),
    durationMs: Date.now() - started,
    articleCount: 0,
    source: null,
    articles: [],
    error: normalizeSourceError(lastError),
    processingError: null,
  };
}

async function runCollection(registry, options = {}) {
  const settings = {
    concurrency: options.concurrency ?? 8,
    timeoutMs: options.timeoutMs ?? 20000,
    retryAttempts: options.retryAttempts ?? 1,
    retryDelayMs: options.retryDelayMs ?? 500,
  };
  if (!Number.isInteger(settings.retryAttempts) || settings.retryAttempts < 0) {
    throw new RangeError('retryAttempts must be a non-negative integer');
  }

  const startedAt = new Date();
  const results = await mapWithConcurrency(registry, settings.concurrency, async (source) => {
    const result = await executeSource(source, settings);
    if (typeof options.onResult === 'function') {
      try {
        await options.onResult(result);
      } catch (error) {
        result.processingError = {
          code: error.code || 'SOURCE_RESULT_PROCESSING_FAILED',
          message: error.message || 'Source result processing failed',
        };
      }
    }
    return result;
  });
  const completedAt = new Date();

  return {
    startedAt,
    completedAt,
    durationMs: completedAt.getTime() - startedAt.getTime(),
    sourceCount: results.length,
    succeededCount: results.filter((result) => result.status === 'succeeded').length,
    failedCount: results.filter((result) => result.status === 'failed').length,
    articleCount: results.reduce((total, result) => total + result.articleCount, 0),
    results,
  };
}

module.exports = { runCollection, executeSource, normalizeSourceError, isRetryableSourceError, getHttpStatus, sanitizeErrorMessage };