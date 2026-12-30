const test = require('node:test');
const assert = require('node:assert/strict');
const {
  requestFeed,
  validatePublisherUrl,
  isBlockedAddress,
} = require('../../services/collection/rssTransport');

function createCache(initial = null) {
  let value = initial;
  return {
    findOne: () => ({ lean: async () => value }),
    updateOne: async (filter, update) => {
      value = { ...(value || {}), ...update.$set };
      return { acknowledged: true };
    },
    get value() {
      return value;
    },
  };
}

function createHttpClient(responses) {
  const calls = [];
  return {
    calls,
    request: async (config) => {
      calls.push(config);
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response;
    },
  };
}

test('publisher requests send conditional validators and reuse cached XML on 304', async () => {
  const cache = createCache({
    cache_key: 'unused',
    etag: '"version-1"',
    last_modified: 'Tue, 01 Dec 2026 10:00:00 GMT',
    body: Buffer.from('<rss><channel><title>Cached</title></channel></rss>'),
  });
  const httpClient = createHttpClient([{ status: 304, data: Buffer.alloc(0), headers: {} }]);
  const result = await requestFeed('https://publisher.example/feed.xml', {
    cacheModel: cache,
    httpClient,
    resolveHost: async () => ({ address: '93.184.216.34', family: 4 }),
  });

  assert.equal(result.notModified, true);
  assert.match(result.body.toString(), /Cached/);
  assert.equal(httpClient.calls[0].headers['If-None-Match'], '"version-1"');
  assert.equal(httpClient.calls[0].headers['If-Modified-Since'], 'Tue, 01 Dec 2026 10:00:00 GMT');
  assert.equal(httpClient.calls[0].maxRedirects, 0);
  assert.equal(httpClient.calls[0].proxy, false);
});

test('publisher requests persist ETag, Last-Modified and bounded response bodies', async () => {
  const cache = createCache();
  const httpClient = createHttpClient([{
    status: 200,
    data: Buffer.from('<rss/>'),
    headers: { etag: '"v2"', 'last-modified': 'Wed, 02 Dec 2026 10:00:00 GMT', 'content-type': 'application/rss+xml' },
  }]);
  const result = await requestFeed('https://publisher.example/feed.xml', {
    cacheModel: cache,
    httpClient,
    maxBytes: 1024,
    resolveHost: async () => ({ address: '93.184.216.34', family: 4 }),
  });

  assert.equal(result.status, 200);
  assert.equal(cache.value.etag, '"v2"');
  assert.equal(cache.value.last_modified, 'Wed, 02 Dec 2026 10:00:00 GMT');
  assert.equal(cache.value.body.toString(), '<rss/>');
  assert.ok(cache.value.expires_at instanceof Date);
});

test('publisher redirects are validated and capped', async () => {
  const cache = createCache();
  const httpClient = createHttpClient([
    { status: 302, headers: { location: 'http://127.0.0.1/internal' } },
  ]);
  await assert.rejects(
    requestFeed('https://publisher.example/feed.xml', {
      cacheModel: cache,
      httpClient,
      resolveHost: async (hostname) => ({ address: hostname === '127.0.0.1' ? '127.0.0.1' : '93.184.216.34', family: 4 }),
    }),
    { code: 'SSRF_BLOCKED' }
  );
});

test('publisher response size is enforced after download', async () => {
  const httpClient = createHttpClient([{
    status: 200,
    data: Buffer.from('123456789'),
    headers: { 'content-length': '9' },
  }]);
  await assert.rejects(
    requestFeed('https://publisher.example/feed.xml', {
      cacheModel: createCache(),
      httpClient,
      maxBytes: 8,
      resolveHost: async () => ({ address: '93.184.216.34', family: 4 }),
    }),
    { code: 'RESPONSE_TOO_LARGE' }
  );
});

test('publisher URL validation blocks unsafe schemes and embedded credentials', () => {
  assert.throws(() => validatePublisherUrl('file:///etc/passwd'), { code: 'INVALID_SOURCE_URL' });
  assert.throws(() => validatePublisherUrl('https://user:pass@publisher.example/feed'), { code: 'INVALID_SOURCE_URL' });
});

test('private and reserved IP addresses are blocked', () => {
  for (const address of ['127.0.0.1', '10.0.0.2', '172.16.0.1', '192.168.1.1', '169.254.1.1', '::1', 'fc00::1', 'fe80::1']) {
    assert.equal(isBlockedAddress(address), true, address);
  }
  assert.equal(isBlockedAddress('93.184.216.34'), false);
});
