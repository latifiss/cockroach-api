const { randomUUID, randomBytes, createHash } = require('crypto');
const CollectionRun = require('../models/collectionRun.model');
const SourceHealth = require('../models/sourceHealth.model');
const SchedulerLease = require('../models/schedulerLease.model');
const { resolveSourceName } = require('../services/collection/sourceRegistry');
const { sourceRegistry } = require('../services/collection');
const SourceRunLog = require('../models/sourceRunLog.model');
const SourceCheckRequest = require('../models/sourceCheckRequest.model');
const ApiClient = require('../models/apiClient.model');
const SourcePolicy = require('../models/sourcePolicy.model');
const { parsePagination } = require('../services/api/query');
const { getDistributedSourcePollingStatus } = require('../services/collection/sourcePollingService');

const PIPELINE_LEASE_ID = 'news-intelligence-pipeline';
const PIPELINE_STALE_AFTER_MS = Math.max(60 * 1000, Number.parseInt(process.env.PIPELINE_STALE_AFTER_MS, 10) || 10 * 60 * 1000);
const configuredSourceNames = new Map(sourceRegistry.map(({ id, name }) => [id, name]));
const configuredSourceDomains = new Map(sourceRegistry.map(({ id, domain_url }) => [id, domain_url]));
const configuredSourceCategories = new Map(sourceRegistry.map(({ id, source_category }) => [id, source_category]));

const API_SCOPES = new Set(['news:read', 'stories:read', 'sources:read', 'webhooks:manage']);

function createApiKeyValue() {
  return 'tn_live_' + randomBytes(32).toString('base64url');
}

function hashApiKey(value) {
  return createHash('sha256').update(value).digest('hex');
}

function parseApiClientLimits(body) {
  const values = {
    rate_limit_per_minute: body.rate_limit_per_minute ?? 60,
    quota_per_day: body.quota_per_day ?? 10000,
    quota_per_month: body.quota_per_month ?? 100000,
  };
  for (const [name, value] of Object.entries(values)) {
    if (!Number.isInteger(value) || value < 1) return { error: name + ' must be a positive integer' };
  }
  if (values.rate_limit_per_minute > 10000 || values.quota_per_day > 10000000 || values.quota_per_month > 100000000) {
    return { error: 'API client limits exceed the supported maximum' };
  }
  return { values };
}

async function listApiClients(req, res) {
  try {
    const clients = await ApiClient.find().select('-key_hash').sort({ createdAt: -1 }).lean();
    return res.json({ data: clients });
  } catch {
    return res.status(500).json({ error: 'Failed to retrieve API clients' });
  }
}

async function createApiClient(req, res) {
  const name = String(req.body?.name || '').trim();
  if (!name || name.length > 120) return res.status(400).json({ error: 'Client name is required and must be 120 characters or fewer' });
  const scopes = req.body?.scopes ?? ['news:read', 'stories:read', 'sources:read'];
  if (!Array.isArray(scopes) || scopes.length === 0 || scopes.some((scope) => !API_SCOPES.has(scope))) {
    return res.status(400).json({ error: 'Scopes must be a non-empty list of supported read scopes' });
  }
  const limits = parseApiClientLimits(req.body || {});
  if (limits.error) return res.status(400).json({ error: limits.error });
  let expiresAt = null;
  if (req.body?.expires_at) {
    expiresAt = new Date(req.body.expires_at);
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt <= new Date()) {
      return res.status(400).json({ error: 'expires_at must be a valid future date' });
    }
  }
  const key = createApiKeyValue();
  try {
    const client = await ApiClient.create({
      client_id: randomUUID(),
      name,
      key_hash: hashApiKey(key),
      key_prefix: key.slice(0, 16),
      scopes: [...new Set(scopes)],
      ...limits.values,
      expires_at: expiresAt,
    });
    return res.status(201).json({
      data: {
        client_id: client.client_id,
        name: client.name,
        key_prefix: client.key_prefix,
        scopes: client.scopes,
        rate_limit_per_minute: client.rate_limit_per_minute,
        quota_per_day: client.quota_per_day,
        quota_per_month: client.quota_per_month,
        expires_at: client.expires_at,
      },
      secret: { api_key: key, warning: 'Copy this key now. It cannot be retrieved again.' },
    });
  } catch {
    return res.status(500).json({ error: 'Failed to create API client' });
  }
}

async function rotateApiClientKey(req, res) {
  const key = createApiKeyValue();
  try {
    const client = await ApiClient.findOneAndUpdate(
      { client_id: req.params.clientId, status: 'active' },
      { $set: { key_hash: hashApiKey(key), key_prefix: key.slice(0, 16) } },
      { new: true }
    ).select('-key_hash').lean();
    if (!client) return res.status(404).json({ error: 'Active API client not found' });
    return res.json({
      data: client,
      secret: { api_key: key, warning: 'The previous key is now invalid. Copy this key now; it cannot be retrieved again.' },
    });
  } catch {
    return res.status(500).json({ error: 'Failed to rotate API client key' });
  }
}

async function revokeApiClient(req, res) {
  try {
    const client = await ApiClient.findOneAndUpdate(
      { client_id: req.params.clientId, status: 'active' },
      { $set: { status: 'revoked', revoked_at: new Date() } },
      { new: true }
    ).select('-key_hash').lean();
    if (!client) return res.status(404).json({ error: 'Active API client not found' });
    return res.json({ data: client });
  } catch {
    return res.status(500).json({ error: 'Failed to revoke API client' });
  }
}

const SOURCE_ACQUISITION_METHODS = new Set(['unknown', 'rss_feed', 'atom_feed', 'licensed_api', 'public_dataset', 'permitted_html']);
const SOURCE_PERMISSION_STATUSES = new Set(['unverified', 'permitted', 'licensed', 'restricted', 'blocked']);
const SOURCE_POLICY_BOOLEAN_FIELDS = [
  'attribution_required',
  'headline_allowed',
  'excerpt_allowed',
  'full_text_allowed',
  'image_reuse_allowed',
  'redistribution_allowed',
];

async function getSourcePolicies(req, res) {
  try {
    const policies = await SourcePolicy.find().sort({ source_name: 1 }).lean();
    const byId = new Map(policies.map((policy) => [policy.source_id, policy]));
    const data = sourceRegistry.map((source) => ({
      source_id: source.id,
      source_name: source.name,
      ...source.source_rights,
      ...(byId.get(source.id) || {}),
    }));
    return res.json({ data, meta: { total: data.length, reviewed: policies.length } });
  } catch {
    return res.status(500).json({ error: 'Failed to retrieve source policies' });
  }
}

async function updateSourcePolicy(req, res) {
  const source = sourceRegistry.find((item) => item.id === req.params.sourceId);
  if (!source) return res.status(404).json({ error: 'Configured source not found' });
  const body = req.body || {};
  const acquisitionMethod = body.acquisition_method ?? 'unknown';
  const permissionStatus = body.permission_status ?? 'unverified';
  if (!SOURCE_ACQUISITION_METHODS.has(acquisitionMethod) || !SOURCE_PERMISSION_STATUSES.has(permissionStatus)) {
    return res.status(400).json({ error: 'Invalid acquisition_method or permission_status' });
  }
  const update = {
    source_id: source.id,
    source_name: source.name,
    acquisition_method: acquisitionMethod,
    permission_status: permissionStatus,
    license_name: body.license_name ? String(body.license_name).trim().slice(0, 200) : null,
    terms_url: body.terms_url || null,
    attribution_required: body.attribution_required !== false,
    reviewed_by: body.reviewed_by ? String(body.reviewed_by).trim().slice(0, 120) : null,
    review_notes: body.review_notes ? String(body.review_notes).trim().slice(0, 2000) : null,
    reviewed_at: new Date(),
    review_due_at: null,
  };
  if (update.terms_url) {
    try {
      const url = new URL(update.terms_url);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid terms URL');
      update.terms_url = url.toString();
    } catch {
      return res.status(400).json({ error: 'terms_url must be a valid HTTP(S) URL' });
    }
  }
  for (const field of SOURCE_POLICY_BOOLEAN_FIELDS) {
    if (body[field] !== undefined && typeof body[field] !== 'boolean') {
      return res.status(400).json({ error: field + ' must be a boolean' });
    }
    update[field] = body[field] === undefined ? field === 'attribution_required' : body[field] === true;
  }
  const contentPermissionRequested = SOURCE_POLICY_BOOLEAN_FIELDS.some((field) => field !== 'attribution_required' && update[field]);
  if (contentPermissionRequested && (!update.reviewed_by || (!update.terms_url && !update.review_notes))) {
    return res.status(400).json({ error: 'Content permissions require a reviewer and a terms URL or documented review notes' });
  }
  if (permissionStatus === 'licensed' && !update.license_name) {
    return res.status(400).json({ error: 'A license_name is required for licensed sources' });
  }
  if (permissionStatus === 'unverified' || permissionStatus === 'restricted' || permissionStatus === 'blocked') {
    if (SOURCE_POLICY_BOOLEAN_FIELDS.some((field) => field !== 'attribution_required' && update[field])) {
      return res.status(400).json({ error: 'Content permissions cannot be enabled for unverified, restricted or blocked sources' });
    }
  }
  if (body.content_retention_days !== undefined && body.content_retention_days !== null) {
    if (!Number.isInteger(body.content_retention_days) || body.content_retention_days < 0) {
      return res.status(400).json({ error: 'content_retention_days must be a non-negative integer or null' });
    }
    update.content_retention_days = body.content_retention_days;
  }
  if (body.review_due_at) {
    const date = new Date(body.review_due_at);
    if (!Number.isFinite(date.getTime()) || date <= new Date()) return res.status(400).json({ error: 'review_due_at must be a future date' });
    update.review_due_at = date;
  }
  try {
    const policy = await SourcePolicy.findOneAndUpdate(
      { source_id: source.id },
      { $set: update },
      { new: true, upsert: true, runValidators: true }
    ).lean();
    return res.json({ data: policy });
  } catch {
    return res.status(500).json({ error: 'Failed to update source policy' });
  }
}

function authorizeOperations(req, res, next) {
  const token = process.env.OPS_API_TOKEN;
  if (!token) return res.status(404).json({ error: 'Not found' });
  const authorization = req.get('authorization');
  const suppliedToken = authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() ?? authorization?.trim();
  if (suppliedToken !== token) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  return next();
}

function getPipelineStatus(run, now = new Date()) {
  if (!run) return 'unknown';
  if (run.pipeline_status === 'running') {
    const lastActivityAt = run.pipeline_heartbeat_at
      || run.pipeline_stage_started_at
      || run.pipeline_started_at
      || run.started_at;
    const startedAt = lastActivityAt ? new Date(lastActivityAt).getTime() : 0;
    return startedAt && now.getTime() - startedAt > PIPELINE_STALE_AFTER_MS ? 'stalled' : 'running';
  }
  if (run.pipeline_status === 'failed' || run.status === 'failed' && !run.pipeline_status) return 'failing';
  if (run.pipeline_status === 'skipped') return 'skipped';
  if (run.pipeline_status === 'completed') return 'healthy';
  return 'unknown';
}

function serializeLease(lease, now = new Date()) {
  if (!lease) return { status: 'not_found', is_active: false, acquired_at: null, lease_until: null };
  const leaseUntil = lease.lease_until ? new Date(lease.lease_until) : null;
  const isActive = Boolean(leaseUntil && leaseUntil.getTime() > now.getTime());
  return {
    status: isActive ? 'active' : 'expired',
    is_active: isActive,
    acquired_at: lease.acquired_at || null,
    lease_until: lease.lease_until || null,
  };
}

function serializePipelineRun(run, now) {
  const pipelineStartedAt = run.pipeline_started_at || run.started_at || null;
  const pipelineCompletedAt = run.pipeline_completed_at
    || (run.pipeline_status === 'completed' || run.pipeline_status === 'skipped' ? run.completed_at : null);
  const stageStartedAt = run.pipeline_stage_started_at || null;
  const stageAgeMs = stageStartedAt ? Math.max(0, now.getTime() - new Date(stageStartedAt).getTime()) : null;

  return {
    id: run._id,
    status: run.status,
    pipeline_status: run.pipeline_status || 'pending',
    pipeline_stage: run.pipeline_stage || null,
    pipeline_error: run.pipeline_error || null,
    pipeline_started_at: pipelineStartedAt,
    pipeline_completed_at: pipelineCompletedAt,
    pipeline_duration_ms: run.pipeline_duration_ms ?? null,
    pipeline_heartbeat_at: run.pipeline_heartbeat_at || null,
    pipeline_stage_started_at: stageStartedAt,
    pipeline_stage_completed_at: run.pipeline_stage_completed_at || null,
    pipeline_stage_duration_ms: run.pipeline_stage_duration_ms ?? null,
    stage_age_ms: stageAgeMs,
    started_at: run.started_at,
    completed_at: run.completed_at,
    duration_ms: run.duration_ms,
    source_count: run.source_count || 0,
    succeeded_count: run.succeeded_count || 0,
    failed_count: run.failed_count || 0,
    article_count: run.article_count || 0,
  };
}

async function getPipelineHealth(req, res) {
  try {
    const now = new Date();
    const [runs, lease, sourcePolling] = await Promise.all([
      CollectionRun.find().sort({ started_at: -1 }).limit(10).lean(),
      SchedulerLease.findById(PIPELINE_LEASE_ID).select('lease_until acquired_at').lean(),
      getDistributedSourcePollingStatus(),
    ]);
    const latestRun = runs[0] || null;
    const recordedStatus = getPipelineStatus(latestRun, now);
    const status = sourcePolling.leaseActive
      ? sourcePolling.intelligenceStage === 'error'
        ? 'failing'
        : sourcePolling.intelligenceStage && sourcePolling.intelligenceStage !== 'idle'
          ? 'running'
          : 'healthy'
      : recordedStatus;

    return res.json({
      status,
      checked_at: now,
      stale_after_ms: PIPELINE_STALE_AFTER_MS,
      recorded_pipeline_status: recordedStatus,
      last_run: latestRun ? serializePipelineRun(latestRun, now) : null,
      scheduler_lease: serializeLease(lease, now),
      source_polling: {
        lease_active: sourcePolling.leaseActive,
        source_count: sourcePolling.sourceCount,
        active_polls: sourcePolling.activePolls,
        source_domain_concurrency: sourcePolling.sourceDomainConcurrency,
        active_domains: sourcePolling.activeDomains,
        queued_sources: sourcePolling.queuedSources,
        pending_intelligence_articles: sourcePolling.pendingIntelligenceArticles,
        intelligence_stage: sourcePolling.intelligenceStage,
        last_batch_started_at: sourcePolling.lastBatchStartedAt,
        last_batch_completed_at: sourcePolling.lastBatchCompletedAt,
        last_batch_failed_at: sourcePolling.lastBatchFailedAt,
        last_batch_error: sourcePolling.lastBatchError,
      },
      recent_runs: runs.map((run) => serializePipelineRun(run, now)),
    });
  } catch (error) {
    return res.status(500).json({ error: 'Failed to retrieve pipeline health' });
  }
}

async function getHealthSummary(req, res) {
  try {
    const now = new Date();
    const [sourceRecords, latestRun, lease, sourcePolling] = await Promise.all([
      SourceHealth.find().lean(),
      CollectionRun.findOne().sort({ started_at: -1 }).lean(),
      SchedulerLease.findById(PIPELINE_LEASE_ID).select('lease_until acquired_at').lean(),
      getDistributedSourcePollingStatus(),
    ]);

    const sourceCounts = { healthy: 0, degraded: 0, failing: 0, unknown: 0 };
    const knownSourceIds = new Set();
    for (const source of sourceRecords) {
      if (!configuredSourceNames.has(source.source_id)) continue;
      knownSourceIds.add(source.source_id);
      const status = sourceCounts[source.status] === undefined ? 'unknown' : source.status;
      sourceCounts[status] += 1;
    }
    sourceCounts.unknown += Math.max(0, configuredSourceNames.size - knownSourceIds.size);

    const pipelineStatus = getPipelineStatus(latestRun, now);
    const schedulerLease = serializeLease(lease, now);
    const sourcePollingStatus = !sourcePolling.leaseActive
      ? 'unknown'
      : sourcePolling.intelligenceStage === 'error'
        ? 'failing'
        : sourcePolling.intelligenceStage && sourcePolling.intelligenceStage !== 'idle'
          ? 'running'
          : 'healthy';
    const hasSourceDegradation = sourceCounts.failing > 0 || sourceCounts.degraded > 0 || sourceCounts.unknown > 0;
    const effectivePipelineStatus = sourcePolling.leaseActive ? sourcePollingStatus : pipelineStatus;
    const status = effectivePipelineStatus === 'failing' || effectivePipelineStatus === 'stalled'
      ? 'failing'
      : effectivePipelineStatus === 'healthy' && !hasSourceDegradation
        ? 'healthy'
        : 'degraded';

    const pipelineRun = latestRun ? serializePipelineRun(latestRun, now) : null;
    return res.json({
      status,
      checked_at: now,
      sources: {
        configured: configuredSourceNames.size,
        tracked: knownSourceIds.size,
        untracked: Math.max(0, configuredSourceNames.size - knownSourceIds.size),
        by_status: sourceCounts,
      },
      pipeline: {
        status: effectivePipelineStatus,
        recorded_pipeline_status: pipelineStatus,
        last_run_at: pipelineRun?.pipeline_started_at || null,
        last_completed_at: pipelineRun?.pipeline_completed_at || null,
        last_run_status: latestRun?.status || null,
        last_stage: latestRun?.pipeline_stage || null,
        last_error: latestRun?.pipeline_error || null,
        heartbeat_at: latestRun?.pipeline_heartbeat_at || null,
        stage_started_at: latestRun?.pipeline_stage_started_at || null,
        stage_age_ms: pipelineRun?.stage_age_ms ?? null,
        duration_ms: latestRun?.pipeline_duration_ms ?? null,
      },
      scheduler: schedulerLease,
      source_polling: {
        lease_active: sourcePolling.leaseActive,
        source_count: sourcePolling.sourceCount,
        active_polls: sourcePolling.activePolls,
        queued_sources: sourcePolling.queuedSources,
        pending_intelligence_articles: sourcePolling.pendingIntelligenceArticles,
        intelligence_stage: sourcePolling.intelligenceStage,
        last_batch_started_at: sourcePolling.lastBatchStartedAt,
        last_batch_completed_at: sourcePolling.lastBatchCompletedAt,
        last_batch_failed_at: sourcePolling.lastBatchFailedAt,
        last_batch_error: sourcePolling.lastBatchError,
      },
    });
  } catch (error) {
    return res.status(500).json({ error: 'Failed to retrieve health summary' });
  }
}

async function getSourceHealth(req, res) {
  const pagination = parsePagination(req.query);
  if (pagination.error) return res.status(400).json({ error: pagination.error });
  try {
    const filter = {};
    if (req.query.status) {
      if (!['healthy', 'degraded', 'failing', 'unknown'].includes(req.query.status)) {
        return res.status(400).json({ error: 'Invalid source health status' });
      }
      filter.status = req.query.status;
    }
    const [sources, total] = await Promise.all([
      SourceHealth.find(filter).sort({ status: 1, last_attempt_at: -1 })
        .skip(pagination.skip).limit(pagination.limit).lean(),
      SourceHealth.countDocuments(filter),
    ]);
    for (const source of sources) {
      source.source_name = resolveSourceName(
        source.source_id,
        configuredSourceNames.get(source.source_id),
        source.source_name
      );
      source.domain_url = configuredSourceDomains.get(source.source_id) || source.domain_url;
      source.source_category = configuredSourceCategories.get(source.source_id) || source.source_category || 'News';
    }
    return res.json({
      total,
      page: pagination.page,
      per_page: pagination.limit,
      total_pages: Math.ceil(total / pagination.limit),
      sources,
    });
  } catch {
    return res.status(500).json({ error: 'Failed to retrieve source health' });
  }
}

async function getSourceFailures(req, res) {
  const pagination = parsePagination(req.query);
  if (pagination.error) return res.status(400).json({ error: pagination.error });
  try {
    const filter = { status: { $in: ['degraded', 'failing'] } };
    const [sources, total] = await Promise.all([
      SourceHealth.find(filter).sort({ status: 1, last_attempt_at: -1 })
        .skip(pagination.skip).limit(pagination.limit).lean(),
      SourceHealth.countDocuments(filter),
    ]);
    return res.json({
      data: sources,
      meta: { page: pagination.page, limit: pagination.limit, total, hasMore: pagination.skip + sources.length < total },
    });
  } catch {
    return res.status(500).json({ error: 'Failed to retrieve source failures' });
  }
}

async function getSourceDetail(req, res) {
  try {
    const source = await SourceHealth.findOne({ source_id: req.params.sourceId }).lean();
    if (!source) return res.status(404).json({ error: 'Source health record not found' });
    const recentRuns = await SourceRunLog.find({ source_id: req.params.sourceId })
      .sort({ started_at: -1 }).limit(10).lean();
    return res.json({ source, recent_runs: recentRuns });
  } catch {
    return res.status(500).json({ error: 'Failed to retrieve source details' });
  }
}

async function requestSourceCheck(req, res) {
  const source = sourceRegistry.find((item) => item.id === req.params.sourceId);
  if (!source) return res.status(404).json({ error: 'Configured source not found' });
  try {
    const policy = await SourcePolicy.findOne({ source_id: source.id }).select('permission_status').lean();
    if (policy?.permission_status === 'blocked') {
      return res.status(409).json({ error: 'Source collection is blocked by its publisher permission policy' });
    }
    const existing = await SourceCheckRequest.findOne({
      source_id: source.id,
      status: { $in: ['pending', 'running'] },
    }).lean();
    if (existing) {
      return res.status(409).json({
        error: 'A source check is already queued or running',
        request_id: existing.request_id,
        status: existing.status,
      });
    }
    const retentionDays = Math.max(1, Number.parseInt(process.env.SOURCE_CHECK_REQUEST_RETENTION_DAYS, 10) || 3);
    const request = await SourceCheckRequest.create({
      request_id: randomUUID(),
      source_id: source.id,
      source_name: source.name,
      status: 'pending',
      requested_at: new Date(),
      expires_at: new Date(Date.now() + retentionDays * 24 * 60 * 60 * 1000),
    });
    return res.status(202).json({
      data: { request_id: request.request_id, source_id: source.id, status: request.status },
      meta: { generatedAt: new Date().toISOString() },
    });
  } catch {
    return res.status(500).json({ error: 'Failed to queue source check' });
  }
}

async function getSourceCheckRequest(req, res) {
  try {
    const request = await SourceCheckRequest.findOne({ request_id: req.params.requestId }).lean();
    if (!request) return res.status(404).json({ error: 'Source check request not found' });
    return res.json({ data: request });
  } catch {
    return res.status(500).json({ error: 'Failed to retrieve source check request' });
  }
}

async function getSourceRunHistory(req, res) {
  const pagination = parsePagination(req.query);
  if (pagination.error) return res.status(400).json({ error: pagination.error });
  try {
    const filter = {};
    if (req.query.sourceId) filter.source_id = String(req.query.sourceId).trim();
    if (req.query.status) {
      if (!['succeeded', 'partial', 'failed'].includes(req.query.status)) {
        return res.status(400).json({ error: 'Invalid source run status' });
      }
      filter.status = req.query.status;
    }
    const [runs, total] = await Promise.all([
      SourceRunLog.find(filter).sort({ started_at: -1 }).skip(pagination.skip)
        .limit(pagination.limit).lean(),
      SourceRunLog.countDocuments(filter),
    ]);
    return res.json({
      data: runs,
      meta: { page: pagination.page, limit: pagination.limit, total, hasMore: pagination.skip + runs.length < total },
    });
  } catch {
    return res.status(500).json({ error: 'Failed to retrieve source run history' });
  }
}

async function getCollectionRuns(req, res) {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
    const filter = {};
    if (req.query.status) filter.status = req.query.status;
    const [runs, total] = await Promise.all([
      CollectionRun.find(filter).sort({ started_at: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      CollectionRun.countDocuments(filter),
    ]);
    return res.json({ total, page, per_page: limit, total_pages: Math.ceil(total / limit), runs });
  } catch (error) {
    return res.status(500).json({ error: 'Failed to retrieve collection runs' });
  }
}

async function getCollectionRun(req, res) {
  try {
    const run = await CollectionRun.findById(req.params.id).lean();
    if (!run) return res.status(404).json({ error: 'Collection run not found' });
    return res.json({ run });
  } catch (error) {
    return res.status(400).json({ error: 'Invalid collection run identifier' });
  }
}

module.exports = {
  authorizeOperations,
  getSourcePolicies,
  updateSourcePolicy,
  listApiClients,
  createApiClient,
  rotateApiClientKey,
  revokeApiClient,
  getHealthSummary,
  getPipelineHealth,
  getSourceHealth,
  getSourceFailures,
  getSourceDetail,
  getSourceRunHistory,
  requestSourceCheck,
  getSourceCheckRequest,
  getCollectionRuns,
  getCollectionRun,
  getPipelineStatus,
  serializeLease,
};
