const {
  createSubscription,
  listSubscriptions,
  disableSubscription,
  rotateSubscriptionSecret,
  listDeliveries,
} = require('../../services/webhooks/webhookService');
const WebhookSubscription = require('../../models/webhookSubscription.model');

function getClientId(req) {
  return req.apiClient?.clientId;
}

async function listWebhooks(req, res) {
  try {
    const data = await listSubscriptions(getClientId(req));
    return res.json({ data });
  } catch {
    return res.status(500).json({ error: { code: 'WEBHOOK_QUERY_FAILED', message: 'Unable to retrieve webhook subscriptions.' } });
  }
}

async function createWebhook(req, res) {
  try {
    const result = await createSubscription(getClientId(req), {
      url: req.body?.url,
      events: req.body?.events,
    });
    return res.status(201).json({
      data: result.data,
      secret: {
        signing_secret: result.secret,
        warning: 'Copy this signing secret now. It cannot be retrieved again.',
      },
    });
  } catch (error) {
    const status = ['INVALID_SOURCE_URL', 'INVALID_WEBHOOK_URL', 'INVALID_WEBHOOK_EVENTS'].includes(error.code) ? 400
      : error.code === 'WEBHOOK_ENCRYPTION_NOT_CONFIGURED' ? 503
        : error.code === 'SSRF_BLOCKED' ? 400 : 500;
    return res.status(status).json({
      error: {
        code: error.code || 'WEBHOOK_CREATE_FAILED',
        message: status === 500 ? 'Unable to create webhook subscription.' : error.message,
      },
    });
  }
}

async function deleteWebhook(req, res) {
  try {
    const data = await disableSubscription(getClientId(req), req.params.subscriptionId);
    if (!data) return res.status(404).json({ error: { code: 'WEBHOOK_NOT_FOUND', message: 'Webhook subscription not found.' } });
    return res.json({ data });
  } catch {
    return res.status(500).json({ error: { code: 'WEBHOOK_UPDATE_FAILED', message: 'Unable to disable webhook subscription.' } });
  }
}

async function rotateWebhookSecret(req, res) {
  try {
    const result = await rotateSubscriptionSecret(getClientId(req), req.params.subscriptionId);
    if (!result) return res.status(404).json({ error: { code: 'WEBHOOK_NOT_FOUND', message: 'Active webhook subscription not found.' } });
    return res.json({
      data: result.data,
      secret: {
        signing_secret: result.secret,
        warning: 'The previous signing secret is invalid. Copy this secret now; it cannot be retrieved again.',
      },
    });
  } catch (error) {
    const status = error.code === 'WEBHOOK_ENCRYPTION_NOT_CONFIGURED' ? 503 : 500;
    return res.status(status).json({ error: { code: error.code || 'WEBHOOK_ROTATION_FAILED', message: 'Unable to rotate webhook signing secret.' } });
  }
}

async function getWebhookDeliveries(req, res) {
  const page = Number.parseInt(req.query.page, 10) || 1;
  const limit = Number.parseInt(req.query.limit, 10) || 20;
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    return res.status(400).json({ error: { code: 'INVALID_PAGINATION', message: 'page must be positive and limit must be between 1 and 100.' } });
  }
  try {
    const subscription = await WebhookSubscription.exists({
      client_id: getClientId(req),
      subscription_id: req.params.subscriptionId,
    });
    if (!subscription) return res.status(404).json({ error: { code: 'WEBHOOK_NOT_FOUND', message: 'Webhook subscription not found.' } });
    const result = await listDeliveries(getClientId(req), req.params.subscriptionId, page, limit);
    return res.json({
      data: result.data,
      meta: { page, limit, total: result.total, hasMore: page * limit < result.total },
    });
  } catch {
    return res.status(500).json({ error: { code: 'WEBHOOK_QUERY_FAILED', message: 'Unable to retrieve webhook delivery history.' } });
  }
}

module.exports = { listWebhooks, createWebhook, deleteWebhook, rotateWebhookSecret, getWebhookDeliveries };
