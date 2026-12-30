const test = require('node:test');
const assert = require('node:assert/strict');
const { executeSource, normalizeSourceError, isRetryableSourceError, sanitizeErrorMessage } = require('../../services/collection/collectionOrchestrator');

const options = { timeoutMs: 100, retryAttempts: 0, retryDelayMs: 1 };

test('executeSource marks a returned scraper error as failed', async () => {
  const result = await executeSource({
    id: 'test-collector',
    name: 'Test Publisher',
    fetch: async () => ({ articles: [], error: 'Access denied' }),
  }, options);

  assert.equal(result.status, 'failed');
  assert.equal(result.articleCount, 0);
  assert.equal(result.error.code, 'SOURCE_FETCH_FAILED');
  assert.equal(result.error.message, 'Access denied');
});

test('executeSource preserves HTTP status codes from returned scraper errors', async () => {
  const result = await executeSource({
    id: 'test-http-collector',
    fetch: async () => ({ articles: [], error: { code: 'HTTP_403', message: 'Access denied' } }),
  }, options);

  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'HTTP_403');
});

test('executeSource keeps valid empty feeds successful', async () => {
  const result = await executeSource({
    id: 'empty-feed',
    fetch: async () => ({ articles: [] }),
  }, options);

  assert.equal(result.status, 'succeeded');
  assert.equal(result.articleCount, 0);
  assert.equal(result.error, null);
});

test('normalizeSourceError classifies HTTP response failures', () => {
  assert.deepEqual(normalizeSourceError({ response: { status: 405 }, message: 'Method not allowed' }), {
    name: 'Error',
    code: 'HTTP_405',
    message: 'Method not allowed',
  });
});

test('executeSource does not retry permanent publisher access failures', async () => {
  let calls = 0;
  const result = await executeSource({
    id: 'forbidden-collector',
    fetch: async () => {
      calls += 1;
      return { error: { code: 'HTTP_403', message: 'Access denied' }, articles: [] };
    },
  }, { timeoutMs: 100, retryAttempts: 3, retryDelayMs: 1 });

  assert.equal(calls, 1);
  assert.equal(result.attempts, 1);
  assert.equal(result.error.code, 'HTTP_403');
});

test('executeSource retries transient server failures and succeeds', async () => {
  let calls = 0;
  const result = await executeSource({
    id: 'temporary-server-error',
    fetch: async () => {
      calls += 1;
      if (calls < 3) return { error: { code: 'HTTP_503', message: 'Service unavailable' }, articles: [] };
      return { articles: [{ title: 'Recovered feed item' }] };
    },
  }, { timeoutMs: 100, retryAttempts: 3, retryDelayMs: 1 });

  assert.equal(calls, 3);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.attempts, 3);
  assert.equal(result.articleCount, 1);
});

test('retry policy distinguishes transient and permanent HTTP failures', () => {
  assert.equal(isRetryableSourceError({ code: 'HTTP_408' }), true);
  assert.equal(isRetryableSourceError({ code: 'HTTP_429' }), true);
  assert.equal(isRetryableSourceError({ code: 'HTTP_503' }), true);
  assert.equal(isRetryableSourceError({ code: 'HTTP_403' }), false);
  assert.equal(isRetryableSourceError({ code: 'HTTP_404' }), false);
  assert.equal(isRetryableSourceError({ code: 'INVALID_XML' }), false);
});

test('source errors redact credentials and query tokens', () => {
  const message = sanitizeErrorMessage('Request failed https://user:password@example.test/feed?api_key=private&token=secret Authorization: Bearer hidden');
  assert.equal(message.includes('password'), false);
  assert.equal(message.includes('private'), false);
  assert.equal(message.includes('secret'), false);
  assert.equal(message.includes('hidden'), false);
  assert.match(message, /https:\/\/example\.test\/feed/);
});
