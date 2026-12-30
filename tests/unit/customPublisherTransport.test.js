const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
require('../../services/collection/rssTransport');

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

function response(config, status, body, headers = {}) {
  return { config, status, statusText: 'OK', headers, data: Buffer.from(body), request: {} };
}

const resolveHost = async (hostname) => ({
  address: hostname === 'publisher.example' ? '93.184.216.34' : '93.184.216.35',
  family: 4,
});

test('all custom Axios publisher GETs use bounded conditional transport and cache responses', async () => {
  const cache = createCache();
  let captured;
  const result = await axios.get('https://publisher.example/custom.json', {
    __publisherTransportOptions: { cacheModel: cache, resolveHost },
    adapter: async (config) => {
      captured = config;
      return response(config, 200, '{"ok":true}', {
        etag: '"custom-v1"',
        'last-modified': 'Tue, 01 Dec 2026 10:00:00 GMT',
        'content-type': 'application/json',
      });
    },
  });

  assert.deepEqual(result.data, { ok: true });
  assert.equal(captured.maxRedirects, 0);
  assert.equal(captured.proxy, false);
  assert.equal(captured.maxContentLength, 5 * 1024 * 1024);
  assert.equal(captured.responseType, 'arraybuffer');
  assert.equal(captured.headers['If-None-Match'], undefined);
  assert.equal(cache.value.etag, '"custom-v1"');
  assert.equal(cache.value.last_modified, 'Tue, 01 Dec 2026 10:00:00 GMT');
  assert.equal(cache.value.body.toString(), '{"ok":true}');
});

test('custom Axios publisher GETs reuse cached response bodies after HTTP 304', async () => {
  const cache = createCache({
    etag: '"cached-v1"',
    last_modified: 'Tue, 01 Dec 2026 10:00:00 GMT',
    body: Buffer.from('cached response'),
  });
  let captured;
  const result = await axios.get('https://publisher.example/custom.xml', {
    __publisherTransportOptions: { cacheModel: cache, resolveHost },
    adapter: async (config) => {
      captured = config;
      return response(config, 304, '', {});
    },
  });

  assert.equal(result.status, 200);
  assert.equal(result.data, 'cached response');
  assert.equal(captured.headers['If-None-Match'], '"cached-v1"');
  assert.equal(captured.headers['If-Modified-Since'], 'Tue, 01 Dec 2026 10:00:00 GMT');
});

test('custom Axios publisher redirects are revalidated and pinned to the new host', async () => {
  const cache = createCache();
  const resolvedHosts = [];
  const adapterHosts = [];
  const resolver = async (hostname) => {
    resolvedHosts.push(hostname);
    return { address: hostname === 'publisher.example' ? '93.184.216.34' : '93.184.216.35', family: 4 };
  };
  const result = await axios.get('https://publisher.example/start', {
    __publisherTransportOptions: { cacheModel: cache, resolveHost: resolver },
    adapter: async (config) => {
      adapterHosts.push(config.url);
      if (adapterHosts.length === 1) {
        return { ...response(config, 302, ''), headers: { location: 'https://cdn.example/final' } };
      }
      return response(config, 200, 'complete', { 'content-type': 'text/plain' });
    },
  });

  assert.equal(result.data, 'complete');
  assert.deepEqual(resolvedHosts, ['publisher.example', 'cdn.example']);
  assert.deepEqual(adapterHosts, ['https://publisher.example/start', 'https://cdn.example/final']);
});

test('custom Axios publisher requests reject private destinations before network access', async () => {
  let requested = false;
  await assert.rejects(
    axios.get('https://publisher.example/private', {
      __publisherTransportOptions: {
        cacheModel: createCache(),
        resolveHost: async () => ({ address: '127.0.0.1', family: 4 }),
      },
      adapter: async () => {
        requested = true;
        return {};
      },
    }),
    { code: 'SSRF_BLOCKED' }
  );
  assert.equal(requested, false);
});


test('custom Axios instances receive the same publisher transport controls', async () => {
  const cache = createCache();
  let captured;
  const client = axios.create({ headers: { 'X-Publisher-Client': 'custom-adapter' } });
  const result = await client.get('https://publisher.example/instance.html', {
    __publisherTransportOptions: { cacheModel: cache, resolveHost },
    adapter: async (config) => {
      captured = config;
      return response(config, 200, '<html/>', { 'content-type': 'text/html' });
    },
  });
  assert.equal(result.data, '<html/>');
  assert.equal(captured.proxy, false);
  assert.equal(captured.maxRedirects, 0);
  assert.equal(captured.headers['X-Publisher-Client'], 'custom-adapter');
  assert.equal(cache.value.body.toString(), '<html/>');
});


test('authenticated publisher responses are bounded but are not stored in shared cache', async () => {
  const cache = createCache();
  const client = axios.create();
  await client.get('https://publisher.example/private.json', {
    headers: { Authorization: 'Bearer private-token' },
    __publisherTransportOptions: { cacheModel: cache, resolveHost },
    adapter: async (config) => response(config, 200, '{"private":true}', { 'content-type': 'application/json' }),
  });
  assert.equal(cache.value, null);
});
