const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createApiAccessMiddleware,
  getBucket,
  hashValue,
} = require('../../middleware/apiAccess');

function createResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) { this.statusCode = code; return this; },
    set(name, value) { this.headers[name] = value; return this; },
    json(body) { this.body = body; return this; },
  };
}

function createUsageModel(forcedCount = null) {
  const counts = new Map();
  return {
    counts,
    findOneAndUpdate(filter) {
      const key = filter.bucket_key;
      return {
        lean: async () => {
          const count = (counts.get(key) || 0) + 1;
          counts.set(key, count);
          return { count: forcedCount ?? count };
        },
      };
    },
  };
}

function createRequest(path, key = '') {
  return {
    path,
    ip: '203.0.113.20',
    socket: { remoteAddress: '203.0.113.20' },
    get(name) { return name.toLowerCase() === 'x-api-key' ? key : ''; },
  };
}

test('API key access accepts a valid scoped key and applies distributed quota buckets', async () => {
  const key = 'tn_live_' + 'a'.repeat(43);
  const client = {
    _id: 'mongo-client-id',
    client_id: 'client-1',
    name: 'Integration client',
    scopes: ['news:read'],
    rate_limit_per_minute: 10,
    quota_per_day: 100,
    quota_per_month: 1000,
  };
  const clients = {
    findOne: () => ({ lean: async () => client }),
    updateOne: async () => ({}),
  };
  const usage = createUsageModel();
  const middleware = createApiAccessMiddleware({ clientModel: clients, usageModel: usage, authRequired: true });
  const req = createRequest('/news/latest', key);
  const res = createResponse();
  let called = false;

  await middleware(req, res, () => { called = true; });
  assert.equal(called, true);
  assert.equal(req.apiClient.clientId, 'client-1');
  assert.equal(usage.counts.size, 3);
});

test('API key access rejects requests without a key when authentication is required', async () => {
  const middleware = createApiAccessMiddleware({
    clientModel: { findOne: () => ({ lean: async () => null }) },
    usageModel: createUsageModel(),
    authRequired: true,
  });
  const res = createResponse();
  let called = false;
  await middleware(createRequest('/news/latest'), res, () => { called = true; });
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.error.code, 'API_KEY_REQUIRED');
  assert.equal(called, false);
});

test('API key access rejects insufficient endpoint scopes', async () => {
  const middleware = createApiAccessMiddleware({
    clientModel: { findOne: () => ({ lean: async () => ({ client_id: 'client-1', scopes: ['news:read'] }) }) },
    usageModel: createUsageModel(),
    authRequired: true,
  });
  const res = createResponse();
  await middleware(createRequest('/stories', 'tn_live_' + 'd'.repeat(43)), res, () => {});
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.error.code, 'INSUFFICIENT_SCOPE');
});

test('API key access returns 429 and Retry-After when a quota is exceeded', async () => {
  const client = {
    _id: 'mongo-client-id',
    client_id: 'client-1',
    scopes: ['news:read'],
    rate_limit_per_minute: 1,
    quota_per_day: 100,
    quota_per_month: 1000,
  };
  const middleware = createApiAccessMiddleware({
    clientModel: { findOne: () => ({ lean: async () => client }) },
    usageModel: createUsageModel(2),
    authRequired: true,
  });
  const res = createResponse();
  await middleware(createRequest('/news/latest', 'tn_live_' + 'b'.repeat(43)), res, () => {});
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.error.code, 'API_RATE_LIMIT_EXCEEDED');
  assert.ok(Number(res.headers['Retry-After']) >= 1);
});

test('health and version paths bypass API key enforcement', async () => {
  const middleware = createApiAccessMiddleware({ authRequired: true });
  let called = false;
  await middleware(createRequest('/health'), createResponse(), () => { called = true; });
  assert.equal(called, true);
});

test('usage buckets use UTC minute, day and month boundaries', () => {
  const now = new Date('2026-12-30T12:34:56.789Z');
  assert.equal(getBucket('minute', now).start.toISOString(), '2026-12-30T12:34:00.000Z');
  assert.equal(getBucket('day', now).start.toISOString(), '2026-12-30T00:00:00.000Z');
  assert.equal(getBucket('month', now).start.toISOString(), '2026-12-01T00:00:00.000Z');
});

test('API key hashing is deterministic and does not expose the original key', () => {
  const value = 'tn_live_' + 'c'.repeat(43);
  const digest = hashValue(value);
  assert.equal(digest.length, 64);
  assert.equal(digest, hashValue(value));
  assert.notEqual(digest, value);
});
