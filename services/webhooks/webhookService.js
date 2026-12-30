const crypto = require('crypto');
const https = require('https');
const axios = require('axios');
const { randomUUID, randomBytes } = require('crypto');
const WebhookSubscription = require('../../models/webhookSubscription.model');
const WebhookDelivery = require('../../models/webhookDelivery.model');
const { validatePublisherUrl, resolvePublicHost, isBlockedAddress } = require('../collection/rssTransport');

const SUPPORTED_EVENTS = new Set(['story.updated']);
const MAX_ATTEMPTS = 10;
const DELIVERY_LEASE_MS = 30000;
const DELIVERY_RETENTION_DAYS = Math.max(1, Number.parseInt(process.env.WEBHOOK_DELIVERY_RETENTION_DAYS, 10) || 30);
const REQUEST_TIMEOUT_MS = Math.max(1000, Number.parseInt(process.env.WEBHOOK_TIMEOUT_MS, 10) || 10000);

function getEncryptionKey() {
  const encoded = process.env.WEBHOOK_ENCRYPTION_KEY || '';
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32) {
    throw Object.assign(new Error('WEBHOOK_ENCRYPTION_KEY must be a base64-encoded 32-byte key'), { code: 'WEBHOOK_ENCRYPTION_NOT_CONFIGURED' });
  }
  return key;
}

function encryptSecret(secret) {
  const iv = randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return {
    secret_ciphertext: ciphertext.toString('base64'),
    secret_iv: iv.toString('base64'),
    secret_tag: cipher.getAuthTag().toString('base64'),
  };
}

function decryptSecret(subscription) {
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    getEncryptionKey(),
    Buffer.from(subscription.secret_iv, 'base64')
  );
  decipher.setAuthTag(Buffer.from(subscription.secret_tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(subscription.secret_ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

function validateWebhookUrl(value) {
  const url = validatePublisherUrl(value);
  if (url.search || url.hash) {
    throw Object.assign(new Error('Webhook destination URLs must not contain query strings or fragments'), { code: 'INVALID_WEBHOOK_URL' });
  }
  if (url.protocol !== 'https:') {
    throw Object.assign(new Error('Webhook destinations must use HTTPS'), { code: 'INVALID_WEBHOOK_URL' });
  }
  return url;
}

async function createSubscription(clientId, input, options = {}) {
  const url = validateWebhookUrl(input.url);
  const resolved = await (options.resolveHost || resolvePublicHost)(url.hostname);
  if (isBlockedAddress(resolved.address)) {
    throw Object.assign(new Error('Webhook destination resolves to a restricted network address'), { code: 'SSRF_BLOCKED' });
  }
  const events = [...new Set(input.events || [])];
  if (!events.length || events.some((event) => !SUPPORTED_EVENTS.has(event))) {
    throw Object.assign(new Error('At least one supported webhook event is required'), { code: 'INVALID_WEBHOOK_EVENTS' });
  }
  const secret = 'whsec_' + randomBytes(32).toString('base64url');
  const encrypted = encryptSecret(secret);
  const subscription = await WebhookSubscription.create({
    subscription_id: randomUUID(),
    client_id: clientId,
    url: url.toString(),
    ...encrypted,
    event_types: events,
    status: 'active',
  });
  return {
    data: {
      subscription_id: subscription.subscription_id,
      url: subscription.url,
      events: subscription.event_types,
      status: subscription.status,
      created_at: subscription.created_at,
    },
    secret,
  };
}

async function listSubscriptions(clientId) {
  return WebhookSubscription.find({ client_id: clientId })
    .select('-secret_ciphertext -secret_iv -secret_tag')
    .sort({ created_at: -1 }).lean();
}

async function rotateSubscriptionSecret(clientId, subscriptionId) {
  const secret = 'whsec_' + randomBytes(32).toString('base64url');
  const encrypted = encryptSecret(secret);
  const subscription = await WebhookSubscription.findOneAndUpdate(
    { client_id: clientId, subscription_id: subscriptionId, status: 'active' },
    { $set: encrypted },
    { new: true }
  ).select('-secret_ciphertext -secret_iv -secret_tag').lean();
  return subscription ? { data: subscription, secret } : null;
}

async function disableSubscription(clientId, subscriptionId) {
  return WebhookSubscription.findOneAndUpdate(
    { client_id: clientId, subscription_id: subscriptionId, status: 'active' },
    { $set: { status: 'disabled', disabled_at: new Date() } },
    { new: true }
  ).select('-secret_ciphertext -secret_iv -secret_tag').lean();
}

async function listDeliveries(clientId, subscriptionId, page = 1, limit = 20) {
  const filter = { client_id: clientId, subscription_id: subscriptionId };
  const [data, total] = await Promise.all([
    WebhookDelivery.find(filter).select('-payload').sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    WebhookDelivery.countDocuments(filter),
  ]);
  return { data, total, page, limit };
}

async function enqueueWebhookEvent(eventType, data, options = {}) {
  if (!SUPPORTED_EVENTS.has(eventType)) return { queued: 0 };
  const subscriptions = await (options.subscriptionModel || WebhookSubscription).find({
    status: 'active',
    event_types: eventType,
  }).lean();
  if (!subscriptions.length) return { queued: 0 };
  const eventId = options.eventId || randomUUID();
  const timestamp = new Date().toISOString();
  const operations = subscriptions.map((subscription) => ({
    updateOne: {
      filter: { event_id: eventId, subscription_id: subscription.subscription_id },
      update: {
        $setOnInsert: {
          delivery_id: randomUUID(),
          event_id: eventId,
          subscription_id: subscription.subscription_id,
          client_id: subscription.client_id,
          event_type: eventType,
          payload: { id: eventId, type: eventType, createdAt: timestamp, data },
          status: 'pending',
          attempt_count: 0,
          next_attempt_at: new Date(),
          expires_at: new Date(Date.now() + DELIVERY_RETENTION_DAYS * 86400000),
        },
      },
      upsert: true,
    },
  }));
  await (options.deliveryModel || WebhookDelivery).bulkWrite(operations, { ordered: false });
  return { queued: operations.length, eventId };
}

function retryAfterMs(headers = {}) {
  const value = headers['retry-after'];
  if (value === undefined) return null;
  const seconds = Number(value);
  const target = Number.isFinite(seconds) ? Date.now() + seconds * 1000 : new Date(value).getTime();
  return Number.isFinite(target) ? Math.max(0, Math.min(3600000, target - Date.now())) : null;
}

function getRetryDelay(attempt, headers) {
  const requested = retryAfterMs(headers);
  if (requested !== null) return requested;
  const ceiling = Math.min(3600000, 5000 * (2 ** Math.max(0, attempt - 1)));
  return Math.round(ceiling * (0.5 + Math.random() * 0.5));
}

async function deliverOneWebhook(options = {}) {
  const deliveryModel = options.deliveryModel || WebhookDelivery;
  const subscriptionModel = options.subscriptionModel || WebhookSubscription;
  const now = new Date();
  await options.assertLease?.();
  const delivery = await deliveryModel.findOneAndUpdate(
    {
      $or: [
        { status: 'pending', next_attempt_at: { $lte: now } },
        { status: 'running', lease_until: { $lte: now } },
      ],
    },
    {
      $set: { status: 'running', lease_until: new Date(now.getTime() + DELIVERY_LEASE_MS) },
      $inc: { attempt_count: 1 },
    },
    { new: true, sort: { next_attempt_at: 1 } }
  ).lean();
  if (!delivery) return { processed: false };

  try {
    await options.assertLease?.();
    const subscription = await subscriptionModel.findOne({
      subscription_id: delivery.subscription_id,
      client_id: delivery.client_id,
      status: 'active',
    }).lean();
    if (!subscription) {
      await deliveryModel.updateOne(
        { _id: delivery._id, status: 'running' },
        { $set: { status: 'failed', lease_until: null, last_error_code: 'SUBSCRIPTION_INACTIVE', last_error_message: 'Webhook subscription is inactive.' } }
      );
      return { processed: true, status: 'failed' };
    }

    const url = validateWebhookUrl(subscription.url);
    const resolved = await (options.resolveHost || resolvePublicHost)(url.hostname);
    if (isBlockedAddress(resolved.address)) throw Object.assign(new Error('Restricted destination'), { code: 'SSRF_BLOCKED' });
    const body = JSON.stringify(delivery.payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = crypto.createHmac('sha256', decryptSecret(subscription))
      .update(timestamp + '.' + body)
      .digest('hex');
    const lookup = (hostname, lookupOptions, callback) => callback(null, resolved.address, resolved.family);
    const response = await (options.httpClient || axios).post(url.toString(), body, {
      timeout: REQUEST_TIMEOUT_MS,
      maxContentLength: 65536,
      maxBodyLength: 65536,
      maxRedirects: 0,
      proxy: false,
      validateStatus: (status) => status >= 200 && status < 300,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': process.env.SOURCE_HTTP_USER_AGENT || 'TheNewsAPI/1.0',
        'X-TheNewsAPI-Event': delivery.event_type,
        'X-TheNewsAPI-Event-Id': delivery.event_id,
        'X-TheNewsAPI-Timestamp': timestamp,
        'X-TheNewsAPI-Signature': 'sha256=' + signature,
      },
      httpsAgent: new https.Agent({ keepAlive: false, lookup }),
    });
    await deliveryModel.updateOne(
      { _id: delivery._id, status: 'running' },
      { $set: { status: 'delivered', delivered_at: new Date(), lease_until: null, last_http_status: response.status, last_error_code: null, last_error_message: null } }
    );
    return { processed: true, status: 'delivered' };
  } catch (error) {
    const status = Number(error?.response?.status) || null;
    const retryable = !['SSRF_BLOCKED', 'INVALID_WEBHOOK_URL', 'WEBHOOK_ENCRYPTION_NOT_CONFIGURED'].includes(error.code)
      && (!status || status === 408 || status === 425 || status === 429 || status >= 500);
    const exhausted = delivery.attempt_count >= MAX_ATTEMPTS || !retryable;
    const retryAt = new Date(Date.now() + getRetryDelay(delivery.attempt_count, error?.response?.headers || {}));
    await deliveryModel.updateOne(
      { _id: delivery._id, status: 'running' },
      {
        $set: {
          status: exhausted ? 'failed' : 'pending',
          next_attempt_at: retryAt,
          lease_until: null,
          last_http_status: status,
          last_error_code: error.code || (status ? 'HTTP_' + status : 'WEBHOOK_DELIVERY_FAILED'),
          last_error_message: error.code === 'SSRF_BLOCKED' ? 'Destination resolves to a restricted network address.' : 'Webhook delivery failed.',
        },
      }
    );
    return { processed: true, status: exhausted ? 'failed' : 'pending' };
  }
}

module.exports = {
  SUPPORTED_EVENTS,
  createSubscription,
  listSubscriptions,
  disableSubscription,
  rotateSubscriptionSecret,
  listDeliveries,
  enqueueWebhookEvent,
  deliverOneWebhook,
  encryptSecret,
  decryptSecret,
  validateWebhookUrl,
  getRetryDelay,
};
