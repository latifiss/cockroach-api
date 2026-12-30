const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const {
  encryptSecret,
  decryptSecret,
  validateWebhookUrl,
  enqueueWebhookEvent,
  deliverOneWebhook,
} = require('../../services/webhooks/webhookService');

const signingKey = Buffer.alloc(32, 7).toString('base64');

function createDeliveryModel(delivery) {
  const updates = [];
  return {
    updates,
    findOneAndUpdate: () => ({ lean: async () => delivery }),
    updateOne: async (filter, update) => { updates.push(update.$set); return {}; },
    bulkWrite: async (operations) => ({ operations }),
    find: () => ({ select() { return this; }, sort() { return this; }, skip() { return this; }, limit() { return this; }, lean: async () => [] }),
    countDocuments: async () => 0,
  };
}

test('webhook signing secrets encrypt and decrypt with authenticated encryption', () => {
  process.env.WEBHOOK_ENCRYPTION_KEY = signingKey;
  const secret = 'whsec_' + 'x'.repeat(40);
  const encrypted = encryptSecret(secret);
  assert.notEqual(encrypted.secret_ciphertext, secret);
  assert.equal(decryptSecret(encrypted), secret);
  assert.notEqual(encrypted.secret_iv, encrypted.secret_tag);
});

test('webhook destination validation requires safe HTTPS without query credentials', () => {
  assert.equal(validateWebhookUrl('https://hooks.example.com/events').protocol, 'https:');
  assert.throws(() => validateWebhookUrl('http://hooks.example.com/events'), { code: 'INVALID_WEBHOOK_URL' });
  assert.throws(() => validateWebhookUrl('https://hooks.example.com/events?token=secret'), { code: 'INVALID_WEBHOOK_URL' });
  assert.throws(() => validateWebhookUrl('https://user:pass@hooks.example.com/events'), { code: 'INVALID_SOURCE_URL' });
});

test('webhook event enqueue creates one durable delivery per active subscription', async () => {
  const operations = [];
  const result = await enqueueWebhookEvent('story.updated', { clusterCount: 2 }, {
    eventId: 'event-1',
    subscriptionModel: { find: () => ({ lean: async () => [
      { subscription_id: 'sub-1', client_id: 'client-1' },
      { subscription_id: 'sub-2', client_id: 'client-2' },
    ] }) },
    deliveryModel: { bulkWrite: async (value) => { operations.push(...value); return {}; } },
  });
  assert.equal(result.queued, 2);
  assert.equal(result.eventId, 'event-1');
  assert.equal(operations.length, 2);
  assert.equal(operations[0].updateOne.filter.event_id, 'event-1');
  assert.equal(operations[0].updateOne.update.$setOnInsert.status, 'pending');
});

test('webhook delivery sends a timestamped HMAC signature and records success', async () => {
  process.env.WEBHOOK_ENCRYPTION_KEY = signingKey;
  const secret = 'whsec_test-signing-secret';
  const encrypted = encryptSecret(secret);
  const delivery = {
    _id: 'delivery-doc',
    delivery_id: 'delivery-1',
    event_id: 'event-1',
    subscription_id: 'sub-1',
    client_id: 'client-1',
    event_type: 'story.updated',
    payload: { id: 'event-1', type: 'story.updated', createdAt: new Date().toISOString(), data: { clusterCount: 1 } },
    attempt_count: 1,
  };
  const model = createDeliveryModel(delivery);
  let request;
  const result = await deliverOneWebhook({
    deliveryModel: model,
    subscriptionModel: { findOne: () => ({ lean: async () => ({ url: 'https://hooks.example.com/events', ...encrypted }) }) },
    resolveHost: async () => ({ address: '93.184.216.34', family: 4 }),
    httpClient: { post: async (url, body, config) => { request = { url, body, config }; return { status: 204 }; } },
    assertLease: async () => {},
  });
  const timestamp = request.config.headers['X-TheNewsAPI-Timestamp'];
  const expected = crypto.createHmac('sha256', secret).update(timestamp + '.' + request.body).digest('hex');
  assert.equal(result.status, 'delivered');
  assert.equal(request.config.headers['X-TheNewsAPI-Signature'], 'sha256=' + expected);
  assert.equal(request.config.headers['X-TheNewsAPI-Event-Id'], 'event-1');
  assert.equal(request.config.maxRedirects, 0);
  assert.equal(model.updates[0].status, 'delivered');
});

test('webhook delivery fails permanently when its subscription is inactive', async () => {
  const delivery = {
    _id: 'delivery-doc',
    event_id: 'event-2',
    subscription_id: 'sub-2',
    client_id: 'client-2',
    event_type: 'story.updated',
    payload: { id: 'event-2', type: 'story.updated' },
    attempt_count: 1,
  };
  const model = createDeliveryModel(delivery);
  const result = await deliverOneWebhook({
    deliveryModel: model,
    subscriptionModel: { findOne: () => ({ lean: async () => null }) },
    assertLease: async () => {},
  });
  assert.equal(result.status, 'failed');
  assert.equal(model.updates[0].status, 'failed');
  assert.equal(model.updates[0].last_error_code, 'SUBSCRIPTION_INACTIVE');
});


test('webhook delivery retries transient server errors and records a future retry', async () => {
  process.env.WEBHOOK_ENCRYPTION_KEY = signingKey;
  const encrypted = encryptSecret('whsec_retry-test');
  const delivery = {
    _id: 'delivery-doc',
    event_id: 'event-retry',
    subscription_id: 'sub-retry',
    client_id: 'client-retry',
    event_type: 'story.updated',
    payload: { id: 'event-retry', type: 'story.updated' },
    attempt_count: 1,
  };
  const model = createDeliveryModel(delivery);
  const result = await deliverOneWebhook({
    deliveryModel: model,
    subscriptionModel: { findOne: () => ({ lean: async () => ({ url: 'https://hooks.example.com/events', ...encrypted }) }) },
    resolveHost: async () => ({ address: '93.184.216.34', family: 4 }),
    httpClient: { post: async () => { throw Object.assign(new Error('Unavailable'), { response: { status: 503, headers: {} } }); } },
    assertLease: async () => {},
  });
  assert.equal(result.status, 'pending');
  assert.equal(model.updates[0].status, 'pending');
  assert.equal(model.updates[0].last_http_status, 503);
  assert.ok(model.updates[0].next_attempt_at instanceof Date);
});

test('webhook delivery marks an unsafe destination terminal without retrying', async () => {
  process.env.WEBHOOK_ENCRYPTION_KEY = signingKey;
  const encrypted = encryptSecret('whsec_test');
  const delivery = {
    _id: 'delivery-doc',
    event_id: 'event-3',
    subscription_id: 'sub-3',
    client_id: 'client-3',
    event_type: 'story.updated',
    payload: { id: 'event-3', type: 'story.updated' },
    attempt_count: 1,
  };
  const model = createDeliveryModel(delivery);
  const result = await deliverOneWebhook({
    deliveryModel: model,
    subscriptionModel: { findOne: () => ({ lean: async () => ({ url: 'https://hooks.example.com/events', ...encrypted }) }) },
    resolveHost: async () => ({ address: '127.0.0.1', family: 4 }),
    assertLease: async () => {},
  });
  assert.equal(result.status, 'failed');
  assert.equal(model.updates[0].status, 'failed');
  assert.equal(model.updates[0].last_error_code, 'SSRF_BLOCKED');
});
