const crypto = require('crypto');
const ApiClient = require('../models/apiClient.model');
const ApiUsage = require('../models/apiUsage.model');

const DEFAULT_IP_LIMIT = Math.max(1, Number.parseInt(process.env.API_IP_RATE_LIMIT_PER_MINUTE, 10) || 120);
const API_AUTH_REQUIRED = process.env.API_AUTH_REQUIRED === 'true'
  || (process.env.NODE_ENV === 'production' && process.env.API_AUTH_REQUIRED !== 'false');
const ALLOWED_SCOPES = new Set(['news:read', 'stories:read', 'sources:read', 'webhooks:manage']);

function hashValue(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function getClientIp(req) {
  return String(req.ip || req.socket?.remoteAddress || 'unknown').replace(/^::ffff:/, '');
}

function requiredScope(path) {
  if (path.startsWith('/webhooks')) return 'webhooks:manage';
  if (path.startsWith('/stories')) return 'stories:read';
  if (path.startsWith('/sources')) return 'sources:read';
  return 'news:read';
}

function getBucket(type, now = new Date()) {
  const start = new Date(now);
  if (type === 'minute') start.setSeconds(0, 0);
  else if (type === 'day') start.setUTCHours(0, 0, 0, 0);
  else {
    start.setUTCDate(1);
    start.setUTCHours(0, 0, 0, 0);
  }
  const end = new Date(start);
  if (type === 'minute') end.setUTCMinutes(end.getUTCMinutes() + 1);
  else if (type === 'day') end.setUTCDate(end.getUTCDate() + 1);
  else end.setUTCMonth(end.getUTCMonth() + 1);
  return { start, end };
}

async function incrementUsage(subjectId, type, limit, now = new Date(), usageModel = ApiUsage) {
  const bucket = getBucket(type, now);
  const bucketKey = hashValue(subjectId + ':' + type + ':' + bucket.start.toISOString());
  const expiresAt = new Date(bucket.end.getTime() + 24 * 60 * 60 * 1000);
  const update = () => usageModel.findOneAndUpdate(
    { bucket_key: bucketKey },
    {
      $inc: { count: 1 },
      $setOnInsert: {
        bucket_key: bucketKey,
        subject_id: subjectId,
        bucket_type: type,
        bucket_start: bucket.start,
        expires_at: expiresAt,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();

  let record;
  try {
    record = await update();
  } catch (error) {
    if (error.code !== 11000) throw error;
    record = await update();
  }
  return {
    allowed: record.count <= limit,
    count: record.count,
    limit,
    resetAt: bucket.end,
  };
}

function sendRateLimit(res, result, code) {
  const retryAfter = Math.max(1, Math.ceil((result.resetAt.getTime() - Date.now()) / 1000));
  res.set('Retry-After', String(retryAfter));
  res.set('RateLimit-Limit', String(result.limit));
  res.set('RateLimit-Remaining', String(Math.max(0, result.limit - result.count)));
  return res.status(429).json({
    error: {
      code,
      message: 'API request limit exceeded. Retry after the indicated interval.',
      retryAfter,
    },
  });
}

function createApiAccessMiddleware(options = {}) {
  const clients = options.clientModel || ApiClient;
  const usage = options.usageModel || ApiUsage;
  const authRequired = options.authRequired ?? API_AUTH_REQUIRED;
  const ipLimit = options.ipLimit ?? DEFAULT_IP_LIMIT;

  return async function apiAccess(req, res, next) {
    if (req.path === '/health' || req.path === '/version') return next();

    try {
      const rawKey = String(req.get('x-api-key') || '').trim();
      if (!rawKey) {
        if (authRequired) {
          return res.status(401).json({ error: { code: 'API_KEY_REQUIRED', message: 'A valid x-api-key header is required.' } });
        }
        const ipSubject = 'ip:' + hashValue(getClientIp(req));
        const result = await incrementUsage(ipSubject, 'minute', ipLimit, new Date(), usage);
        if (!result.allowed) return sendRateLimit(res, result, 'IP_RATE_LIMIT_EXCEEDED');
        req.apiClient = null;
        return next();
      }

      if (rawKey.length < 32 || rawKey.length > 160) {
        return res.status(401).json({ error: { code: 'INVALID_API_KEY', message: 'API key is invalid or revoked.' } });
      }
      const client = await clients.findOne({ key_hash: hashValue(rawKey), status: 'active' }).lean();
      if (!client || (client.expires_at && client.expires_at <= new Date())) {
        return res.status(401).json({ error: { code: 'INVALID_API_KEY', message: 'API key is invalid or revoked.' } });
      }
      const scope = requiredScope(req.path);
      if (!Array.isArray(client.scopes) || !client.scopes.includes(scope)) {
        return res.status(403).json({ error: { code: 'INSUFFICIENT_SCOPE', message: 'API key does not permit this endpoint.' } });
      }

      const now = new Date();
      const checks = [
        ['minute', client.rate_limit_per_minute, 'API_RATE_LIMIT_EXCEEDED'],
        ['day', client.quota_per_day, 'DAILY_QUOTA_EXCEEDED'],
        ['month', client.quota_per_month, 'MONTHLY_QUOTA_EXCEEDED'],
      ];
      for (const [type, limit, code] of checks) {
        const result = await incrementUsage(client.client_id, type, limit, now, usage);
        if (!result.allowed) return sendRateLimit(res, result, code);
      }

      clients.updateOne({ _id: client._id, status: 'active' }, { $set: { last_used_at: now } }).catch(() => {});
      req.apiClient = { clientId: client.client_id, name: client.name, scopes: client.scopes };
      return next();
    } catch {
      return res.status(503).json({ error: { code: 'API_ACCESS_UNAVAILABLE', message: 'API access control is temporarily unavailable.' } });
    }
  };
}

module.exports = {
  createApiAccessMiddleware,
  incrementUsage,
  getBucket,
  requiredScope,
  hashValue,
  ALLOWED_SCOPES,
  API_AUTH_REQUIRED,
};
