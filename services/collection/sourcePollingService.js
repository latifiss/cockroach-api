const { sourceRegistry } = require('./index');
const { executeSource, normalizeSourceError } = require('./collectionOrchestrator');
const { normalizeArticle, deduplicateCanonicalArticles } = require('../articles/canonicalArticle');
const { scoreArticlesRelevance } = require('../../utils/articleRelevance');
const { persistLatestArticles } = require('../articles/latestPersistence');
const { transitionSourceHealth } = require('../operations/sourceHealth');
const { persistSourceRunLog } = require('../operations/sourceRunLogs');
const SourceCheckRequest = require('../../models/sourceCheckRequest.model');
const SourcePolicy = require('../../models/sourcePolicy.model');
const SourceHealth = require('../../models/sourceHealth.model');
const Latest = require('../../models/latest.model');
const News = require('../../models/news.model');
const { clusterNewsArticles } = require('../../utils/newsCluster');
const { persistNewsClustersIncremental } = require('../articles/newsPersistence');
const { loadRuntimeConfig } = require('../../config/runtime');
const { createLogger } = require('../../utils/logger');
const { randomUUID } = require('crypto');
const SchedulerLease = require('../../models/schedulerLease.model');
const { withMongoPersistence, getMongoPersistenceStatus } = require('../../utils/mongoPersistenceLimiter');
const {
  findQueuedAndRecentArticles,
  findRecentlyIngestedArticles,
} = require('../articles/latestIntelligenceQueries');
const { createIntelligenceArticleQueue } = require('./intelligenceArticleQueue');
const { getSourceDomain, acquireDomainSlot, releaseDomainSlot } = require('./domainConcurrency');
const { deliverOneWebhook, enqueueWebhookEvent } = require('../webhooks/webhookService');

const logger = createLogger();
const POLL_INTERVAL_MS = Math.max(30000, Number.parseInt(process.env.SOURCE_POLL_INTERVAL_MS, 10) || 5 * 60 * 1000);
const SOURCE_POLL_CONCURRENCY = loadRuntimeConfig().collectionConcurrency;
const SOURCE_DOMAIN_CONCURRENCY = Math.max(1, Number.parseInt(process.env.SOURCE_DOMAIN_CONCURRENCY, 10) || 2);
const INTELLIGENCE_DEBOUNCE_MS = Math.max(1000, Number.parseInt(process.env.INTELLIGENCE_DEBOUNCE_MS, 10) || 10000);
const INTELLIGENCE_LOOKBACK_HOURS = Math.max(1, Number.parseInt(process.env.INTELLIGENCE_LOOKBACK_HOURS, 10) || 6);
const INTELLIGENCE_ARTICLE_LIMIT = Math.max(100, Number.parseInt(process.env.INTELLIGENCE_ARTICLE_LIMIT, 10) || 1000);
const SOURCE_POLLING_LEASE_ID = 'news-source-polling';
const SOURCE_POLLING_LEASE_DURATION_MS = 2 * 60 * 1000;
const SOURCE_POLLING_LEASE_RENEWAL_MS = 30 * 1000;
const sourcePollingOwner = `${process.pid}:${randomUUID()}`;
let started = false;
let stopped = false;
let intelligenceTimer = null;
let intelligenceQueue = Promise.resolve();
const pendingArticleIds = createIntelligenceArticleQueue();
let retryArticleIds = [];
let activePolls = 0;
let recoveryRetryTimer = null;
let recoveryCursor = null;
let recoveryCutoff = null;
let recoveryComplete = false;
let recoveryPageLoading = false;
let sourcePollingLeaseTimer = null;
let sourceCheckTimer = null;
let sourceCheckProcessing = false;
let webhookDeliveryTimer = null;
let webhookDeliveryProcessing = false;
let lastStaleSourceCheckAt = 0;
let metricsPublishTimer = null;
let intelligenceStage = 'idle';
let intelligenceStageHeartbeatAt = null;
let lastQueueTriggeredAt = null;
let lastBatchStartedAt = null;
let lastBatchCompletedAt = null;
let lastBatchFailedAt = null;
let lastBatchError = null;
const sourcePollingTimers = new Map();
const inFlightSources = new Set();
const sourcePollQueue = [];
const queuedSources = new Set();
const activeDomains = new Map();

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function getPollingMetrics() {
  return {
    activePolls,
    activeDomains: Object.fromEntries(activeDomains),
    inFlightSources: [...inFlightSources],
    pendingIntelligenceArticles: pendingArticleIds.size,
    mongoPersistence: getMongoPersistenceStatus(),
    intelligenceStage,
    intelligenceStageHeartbeatAt,
    lastQueueTriggeredAt,
    lastBatchStartedAt,
    lastBatchCompletedAt,
    lastBatchFailedAt,
    lastBatchError,
    metricsUpdatedAt: new Date(),
  };
}

function scheduleMetricsPublish() {
  if (metricsPublishTimer || stopped || !started) return;
  metricsPublishTimer = setTimeout(async () => {
    metricsPublishTimer = null;
    try {
      await SchedulerLease.updateOne(
        { _id: SOURCE_POLLING_LEASE_ID, owner: sourcePollingOwner, lease_until: { $gt: new Date() } },
        { $set: { polling_metrics: getPollingMetrics() } }
      );
    } catch (error) {
      logger.error('Source polling metrics publish failed', { error });
    }
  }, 250);
  metricsPublishTimer.unref?.();
}

function sourceOutcome(source, result) {
  return {
    sourceId: source.id,
    sourceName: source.name,
    domain_url: source.domain_url,
    source_category: source.source_category,
    status: result.status,
    completedAt: result.completedAt,
    durationMs: result.durationMs,
    articleCount: result.articleCount,
    error: result.error,
  };
}

async function persistSourceHealth(source, result, newArticleCount = 0) {
  return withMongoPersistence(async () => {
    const previous = await SourceHealth.findOne({ source_id: source.id }).lean();
    const health = transitionSourceHealth(previous || {}, sourceOutcome(source, result), source.name);
    await SourceHealth.updateOne(
      { source_id: source.id },
      {
        $set: {
          ...health,
          last_new_article_count: newArticleCount,
          poll_interval_ms: POLL_INTERVAL_MS,
          next_fetch_at: new Date(Date.now() + POLL_INTERVAL_MS),
        },
      },
      { upsert: true }
    );
  });
}

function scheduleIntelligence(articleIds) {
  const added = pendingArticleIds.add(articleIds);
  if (added) {
    lastQueueTriggeredAt = new Date();
    logger.debug('Intelligence articles queued', {
      added,
      pending: pendingArticleIds.size,
    });
    scheduleMetricsPublish();
  }
  if (intelligenceTimer || stopped) return;
  intelligenceTimer = setTimeout(() => {
    intelligenceTimer = null;
    intelligenceQueue = intelligenceQueue
      .then(processIntelligenceQueue)
      .catch((error) => {
        pendingArticleIds.add(retryArticleIds);
        retryArticleIds = [];
        intelligenceStage = 'error';
        lastBatchFailedAt = new Date();
        lastBatchError = error.message;
        scheduleMetricsPublish();
        logger.banner('INTELLIGENCE BATCH FAILED', { stage: intelligenceStage, requeued: pendingArticleIds.size, error: error.message });
        logger.error('Articles returned to queue after intelligence failure', {
          error,
          requeued: pendingArticleIds.size,
        });
        if (!stopped && pendingArticleIds.size) {
          setTimeout(() => scheduleIntelligence([]), 30000).unref?.();
        }
      });
  }, INTELLIGENCE_DEBOUNCE_MS);
}

async function processIntelligenceQueueInternal() {
  if (stopped || pendingArticleIds.size === 0) return;
  assertSourcePollingLease();
  const queuedIds = pendingArticleIds.take();
  retryArticleIds = queuedIds;
  intelligenceStage = 'loading_articles';
  lastBatchStartedAt = new Date();
  lastBatchError = null;
  logger.banner('INTELLIGENCE BATCH STARTED', {
    queuedArticles: queuedIds.length,
    pendingAfterDequeue: pendingArticleIds.size,
    lookbackHours: INTELLIGENCE_LOOKBACK_HOURS,
  });
  scheduleMetricsPublish();
  const cutoff = new Date(Date.now() - INTELLIGENCE_LOOKBACK_HOURS * 60 * 60 * 1000);
  const [queuedArticles, recentArticles] = await findQueuedAndRecentArticles(Latest, {
    queuedIds,
    cutoff,
    limit: INTELLIGENCE_ARTICLE_LIMIT,
    logger,
  });

  assertSourcePollingLease();
  const articlesById = new Map();
  for (const article of [...queuedArticles, ...recentArticles]) {
    if (!article?.article_id || !article?.title) continue;
    articlesById.set(String(article.article_id), {
      ...article,
      meta: article.meta || article.meta_description || '',
      relevance_score: article.relevance_score ?? 1,
      isFirstParty: false,
      isBreaking: false,
      has_image: Boolean(article.has_image || article.image_url),
      source_link: article.source_link || article.canonical_url || article.link || '',
    });
  }

  const articles = [...articlesById.values()];
  logger.debug('Intelligence articles loaded', {
    queuedArticles: queuedIds.length,
    queuedFound: queuedArticles.length,
    recentFound: recentArticles.length,
    candidates: articles.length,
  });
  scheduleMetricsPublish();

  if (!articles.length) {
    retryArticleIds = [];
    intelligenceStage = 'idle';
    lastBatchCompletedAt = new Date();
    logger.banner('INTELLIGENCE BATCH SKIPPED', { reason: 'no usable articles', queuedArticles: queuedIds.length });
    scheduleMetricsPublish();
    if (pendingArticleIds.size) {
      scheduleIntelligence([]);
    } else {
      queueRecentArticlesForIntelligence().catch(retryStartupRecovery);
    }
    return;
  }

  assertSourcePollingLease();
  intelligenceStage = 'clustering';
  logger.debug('News clustering started', { articles: articles.length });
  scheduleMetricsPublish();
  const clusters = await clusterNewsArticles(articles, 0.7);
  assertSourcePollingLease();
  logger.debug('News clustering completed', { articles: articles.length, clusters: clusters.length });
  intelligenceStage = 'persisting_clusters';
  logger.debug('Incremental news cluster persistence started', { clusters: clusters.length });
  scheduleMetricsPublish();
  const persistence = await persistNewsClustersIncremental(News, clusters, {
    logger,
    candidateQueryConcurrency: loadRuntimeConfig().clusterCandidateConcurrency,
    assertLease: assertSourcePollingLease,
  });
  if ((persistence.inserted || 0) + (persistence.updated || 0) > 0) {
    await enqueueWebhookEvent('story.updated', {
      clusterCount: persistence.attempted || 0,
      articleCount: articles.length,
      processedAt: new Date().toISOString(),
    }).catch((error) => logger.error('Story update webhook event enqueue failed', { error }));
  }
  logger.debug('Cluster persistence finished', {
    attempted: persistence.attempted,
    inserted: persistence.inserted,
    updated: persistence.updated,
    detached: persistence.detached,
    removed: persistence.removed,
  });
  retryArticleIds = [];
  intelligenceStage = 'idle';
  lastBatchCompletedAt = new Date();
  scheduleMetricsPublish();

  logger.banner('INTELLIGENCE BATCH COMPLETED', {
    queuedArticles: queuedIds.length,
    candidateArticles: articles.length,
    clusters: persistence.attempted,
    inserted: persistence.inserted,
    updated: persistence.updated,
    detached: persistence.detached,
    removed: persistence.removed,
  });

  if (pendingArticleIds.size) {
    scheduleIntelligence([]);
  } else {
    queueRecentArticlesForIntelligence().catch(retryStartupRecovery);
  }
}

async function processIntelligenceQueue() {
  if (stopped || pendingArticleIds.size === 0) return;
  intelligenceStageHeartbeatAt = new Date();
  const heartbeatTimer = setInterval(() => {
    intelligenceStageHeartbeatAt = new Date();
    scheduleMetricsPublish();
    logger.debug('Intelligence batch heartbeat', {
      stage: intelligenceStage,
      elapsedMs: lastBatchStartedAt ? Date.now() - new Date(lastBatchStartedAt).getTime() : null,
      pendingArticles: pendingArticleIds.size,
      retryArticles: retryArticleIds.length,
    });
  }, 15000);
  heartbeatTimer.unref?.();

  try {
    await processIntelligenceQueueInternal();
  } finally {
    clearInterval(heartbeatTimer);
    intelligenceStageHeartbeatAt = null;
    scheduleMetricsPublish();
  }
}

function enqueueSourcePoll(source) {
  if (stopped || inFlightSources.has(source.id) || queuedSources.has(source.id)) return false;
  queuedSources.add(source.id);
  sourcePollQueue.push(source);
  drainSourcePollQueue();
  return true;
}

function drainSourcePollQueue() {
  while (!stopped && activePolls < SOURCE_POLL_CONCURRENCY && sourcePollQueue.length > 0) {
    const queuedCount = sourcePollQueue.length;
    let source = null;
    for (let index = 0; index < queuedCount; index += 1) {
      const candidate = sourcePollQueue.shift();
      queuedSources.delete(candidate.id);
      if (inFlightSources.has(candidate.id)) continue;
      const domain = getSourceDomain(candidate);
      if ((activeDomains.get(domain) || 0) >= SOURCE_DOMAIN_CONCURRENCY) {
        sourcePollQueue.push(candidate);
        queuedSources.add(candidate.id);
        continue;
      }
      source = candidate;
      break;
    }
    if (!source) return;
    collectOneSource(source).catch((error) => {
      logger.error('Publisher collection escaped its error handler', { source: source.name, error });
    });
  }
}

async function collectOneSource(source) {
  if (stopped || inFlightSources.has(source.id)) return;
  const domain = acquireDomainSlot(activeDomains, source, SOURCE_DOMAIN_CONCURRENCY);
  if (!domain) return;
  inFlightSources.add(source.id);
  activePolls += 1;
  scheduleMetricsPublish();

  try {
    const policy = await SourcePolicy.findOne({ source_id: source.id }).select('permission_status').lean();
    if (policy?.permission_status === 'blocked') {
      logger.warn('Publisher collection skipped because its acquisition policy is blocked', { source: source.name });
      return;
    }
    const runStartedAt = new Date();
    const runStarted = Date.now();
    const metrics = {
      validCount: 0,
      rejectedCount: 0,
      duplicateCount: 0,
      newCount: 0,
      updatedCount: 0,
      metadataUpdatedCount: 0,
      unchangedCount: 0,
      errorStage: 'collection',
    };
    let result;
    let healthResult;
    let runLog = null;
  
    try {
      const config = loadRuntimeConfig();
      result = await executeSource(source, {
        timeoutMs: config.collectionTimeoutMs,
        retryAttempts: config.collectionRetryAttempts,
        retryDelayMs: config.collectionRetryDelayMs,
      });
      healthResult = result;
  
      if (result.status === 'succeeded') {
        metrics.errorStage = 'normalization';
        const normalizedItems = result.articles
          .map((article) => normalizeArticle(article, result.source))
          .filter(Boolean);
        const normalized = deduplicateCanonicalArticles(normalizedItems);
        metrics.validCount = normalizedItems.length;
        metrics.rejectedCount = Math.max(0, result.articleCount - normalizedItems.length);
        metrics.duplicateCount = Math.max(0, normalizedItems.length - normalized.length);
  
        metrics.errorStage = 'persistence';
        const scored = scoreArticlesRelevance(normalized);
        const persistence = await persistLatestArticles(scored, { batchSize: 100 });
        metrics.newCount = persistence.newArticleIds.length;
        metrics.updatedCount = persistence.modified;
        metrics.metadataUpdatedCount = persistence.metadataUpdated;
        metrics.unchangedCount = persistence.unchanged;
        if (persistence.intelligenceArticleIds.length) {
          scheduleIntelligence(persistence.intelligenceArticleIds);
        }
        logger.debug('Publisher collection completed', {
          source: source.name,
          status: result.status,
          fetched: result.articleCount,
          valid: metrics.validCount,
          rejected: metrics.rejectedCount,
          duplicates: metrics.duplicateCount,
          newArticles: metrics.newCount,
          updatedArticles: metrics.updatedCount,
          materiallyChangedArticles: persistence.materiallyChangedArticleIds.length,
          metadataUpdatedArticles: metrics.metadataUpdatedCount,
          unchangedArticles: metrics.unchangedCount,
          durationMs: result.durationMs,
        });
      } else {
        logger.warn('Publisher collection failed', {
          source: source.name,
          code: result.error?.code,
          error: result.error?.message,
          durationMs: result.durationMs,
        });
      }
    } catch (error) {
      metrics.processingError = {
        ...normalizeSourceError(error),
        code: error.code || 'SOURCE_PROCESSING_FAILED',
      };
      logger.error('Publisher collection or processing failed', {
        source: source.name,
        stage: metrics.errorStage,
        error,
      });
      if (!result) {
        result = {
          sourceId: source.id,
          sourceName: source.name,
          domain_url: source.domain_url,
          source_category: source.source_category,
          status: 'failed',
          attempts: 1,
          startedAt: runStartedAt,
          completedAt: new Date(),
          durationMs: Date.now() - runStarted,
          articleCount: 0,
          error: metrics.processingError,
        };
        healthResult = result;
      }
    }
  
    if (healthResult) {
      await persistSourceHealth(source, healthResult, metrics.newCount).catch((error) => {
        logger.error('Publisher health update failed', { source: source.name, error });
      });
    }
    if (result) {
      const logResult = {
        ...result,
        completedAt: new Date(),
        durationMs: Date.now() - runStarted,
      };
      runLog = await persistSourceRunLog(source, logResult, metrics).catch((error) => {
        logger.error('Publisher collection run log persistence failed', { source: source.name, error });
        return null;
      });
    }
    return runLog;
  } finally {
    activePolls -= 1;
    inFlightSources.delete(source.id);
    releaseDomainSlot(activeDomains, domain);
    scheduleMetricsPublish();
    drainSourcePollQueue();
  }
}

async function processManualSourceChecks() {
  if (!started || stopped || sourcePollingLeaseLost || sourceCheckProcessing) return;
  if (!sourcePollingLeaseExpiresAt || Date.now() >= sourcePollingLeaseExpiresAt.getTime()) return;
  sourceCheckProcessing = true;

  try {
    const now = Date.now();
    if (now - lastStaleSourceCheckAt >= 60000) {
      lastStaleSourceCheckAt = now;
      await SourceCheckRequest.updateMany(
        { status: 'running', started_at: { $lt: new Date(now - SOURCE_POLLING_LEASE_DURATION_MS * 2) } },
        { $set: { status: 'pending', started_at: null } }
      );
    }
    const pending = await SourceCheckRequest.findOne({ status: 'pending' })
      .sort({ requested_at: 1 }).lean();
    if (!pending) return;
    const source = sourceRegistry.find((item) => item.id === pending.source_id);
    if (!source) {
      await SourceCheckRequest.updateOne(
        { _id: pending._id, status: 'pending' },
        { $set: { status: 'failed', completed_at: new Date(), error_code: 'SOURCE_NOT_CONFIGURED', error_message: 'Configured source no longer exists.' } }
      );
      return;
    }

    const domain = getSourceDomain(source);
    if (activePolls >= SOURCE_POLL_CONCURRENCY
      || (activeDomains.get(domain) || 0) >= SOURCE_DOMAIN_CONCURRENCY
      || inFlightSources.has(source.id)
      || queuedSources.has(source.id)) return;

    const claimed = await SourceCheckRequest.findOneAndUpdate(
      { _id: pending._id, status: 'pending' },
      { $set: { status: 'running', started_at: new Date() } },
      { new: true }
    ).lean();
    if (!claimed) return;
    if (activePolls >= SOURCE_POLL_CONCURRENCY || (activeDomains.get(domain) || 0) >= SOURCE_DOMAIN_CONCURRENCY || inFlightSources.has(source.id) || queuedSources.has(source.id)) {
      await SourceCheckRequest.updateOne(
        { _id: claimed._id, status: 'running' },
        { $set: { status: 'pending', started_at: null } }
      );
      return;
    }

    try {
      const runLog = await collectOneSource(source);
      if (!runLog) {
        await SourceCheckRequest.updateOne(
          { _id: claimed._id, status: 'running' },
          { $set: { status: 'failed', completed_at: new Date(), error_code: 'SOURCE_CHECK_NOT_EXECUTED', error_message: 'The source check did not complete.' } }
        );
        return;
      }
      await SourceCheckRequest.updateOne(
        { _id: claimed._id, status: 'running' },
        {
          $set: {
            status: 'completed',
            result_status: runLog.status,
            source_run_id: runLog.run_id,
            completed_at: new Date(),
            error_code: runLog.error_code || null,
            error_message: runLog.error_message || null,
          },
        }
      );
    } catch (error) {
      const safeError = normalizeSourceError(error);
      await SourceCheckRequest.updateOne(
        { _id: claimed._id, status: 'running' },
        {
          $set: {
            status: 'failed',
            completed_at: new Date(),
            error_code: safeError.code,
            error_message: safeError.message,
          },
        }
      );
    }
  } catch (error) {
    logger.error('Manual source check queue processing failed', { error });
  } finally {
    sourceCheckProcessing = false;
  }
}


async function processWebhookDeliveryQueue() {
  if (!started || stopped || sourcePollingLeaseLost || webhookDeliveryProcessing) return;
  webhookDeliveryProcessing = true;
  try {
    await assertSourcePollingLease();
    const result = await deliverOneWebhook({ assertLease: assertSourcePollingLease });
    if (result.processed) {
      logger.debug('Webhook delivery processed', { status: result.status });
    }
  } catch (error) {
    logger.error('Webhook delivery queue processing failed', { code: error.code || 'WEBHOOK_QUEUE_FAILED' });
  } finally {
    webhookDeliveryProcessing = false;
  }
}



async function queueRecentArticlesForIntelligence() {
  if (stopped || recoveryComplete || recoveryPageLoading) return;
  recoveryPageLoading = true;
  try {
    recoveryCutoff ||= new Date(Date.now() - 24 * 60 * 60 * 1000);
    const recent = await findRecentlyIngestedArticles(Latest, {
      cutoff: recoveryCutoff,
      limit: INTELLIGENCE_ARTICLE_LIMIT,
      cursor: recoveryCursor,
      logger,
    });
    if (recent.length) {
      const lastArticle = recent[recent.length - 1];
      recoveryCursor = { _id: lastArticle._id };
    }
    recoveryComplete = recent.length < INTELLIGENCE_ARTICLE_LIMIT;
    logger.info('Startup intelligence recovery page loaded', {
      articles: recent.length,
      pageLimit: INTELLIGENCE_ARTICLE_LIMIT,
      recoveryComplete,
    });
    if (recent.length) scheduleIntelligence(recent.map((article) => article.article_id).filter(Boolean));
  } finally {
    recoveryPageLoading = false;
  }
}

function retryStartupRecovery(error) {
  logger.error('Failed to queue recently ingested articles after startup; retrying in 30 seconds', { error });
  if (stopped || recoveryRetryTimer) return;
  recoveryRetryTimer = setTimeout(() => {
    recoveryRetryTimer = null;
    queueRecentArticlesForIntelligence().catch(retryStartupRecovery);
  }, 30000);
  recoveryRetryTimer.unref?.();
}

async function acquireSourcePollingLease() {
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + SOURCE_POLLING_LEASE_DURATION_MS);
  const lease = await SchedulerLease.findOneAndUpdate(
    { _id: SOURCE_POLLING_LEASE_ID, lease_until: { $lte: now } },
    { $set: { owner: sourcePollingOwner, acquired_at: now, lease_until: leaseUntil } },
    { new: true }
  ).lean();

  if (lease?.owner === sourcePollingOwner) return true;

  try {
    await SchedulerLease.create({
      _id: SOURCE_POLLING_LEASE_ID,
      owner: sourcePollingOwner,
      acquired_at: now,
      lease_until: leaseUntil,
    });
    return true;
  } catch (error) {
    if (error.code === 11000) {
      logger.warn('Source polling is already owned by another application instance');
      return false;
    }
    throw error;
  }
}

let sourcePollingLeaseExpiresAt = null;
let sourcePollingLeaseLost = false;

function assertSourcePollingLease() {
  if (sourcePollingLeaseLost || !sourcePollingLeaseExpiresAt || Date.now() >= sourcePollingLeaseExpiresAt.getTime()) {
    sourcePollingLeaseLost = true;
    const error = new Error('Source polling stopped because its lease was lost or expired');
    error.code = 'NEWS_SOURCE_POLLING_LEASE_LOST';
    throw error;
  }
}

async function renewSourcePollingLease() {
  const now = new Date();
  const nextExpiry = new Date(now.getTime() + SOURCE_POLLING_LEASE_DURATION_MS);
  const result = await SchedulerLease.updateOne(
    {
      _id: SOURCE_POLLING_LEASE_ID,
      owner: sourcePollingOwner,
      lease_until: { $gt: now },
    },
    { $set: { lease_until: nextExpiry } }
  );
  const renewed = result.matchedCount === 1;
  if (renewed) sourcePollingLeaseExpiresAt = nextExpiry;
  return renewed;
}

function stopSchedulingAfterLeaseLoss(message, error) {
  sourcePollingLeaseLost = true;
  stopped = true;
  for (const timer of sourcePollingTimers.values()) clearInterval(timer);
  sourcePollingTimers.clear();
  if (sourcePollingLeaseTimer) clearInterval(sourcePollingLeaseTimer);
  sourcePollingLeaseTimer = null;
  if (sourceCheckTimer) clearInterval(sourceCheckTimer);
  sourceCheckTimer = null;
  if (webhookDeliveryTimer) clearInterval(webhookDeliveryTimer);
  webhookDeliveryTimer = null;
  if (error) {
    logger.error(message, { error });
  } else {
    logger.error(message);
  }
}

async function startSourcePolling() {
  if (started) return true;
  const acquired = await acquireSourcePollingLease();
  if (!acquired) return false;

  started = true;
  stopped = false;
  recoveryCursor = null;
  recoveryCutoff = null;
  recoveryComplete = false;
  recoveryPageLoading = false;
  sourcePollingLeaseLost = false;
  sourcePollingLeaseExpiresAt = new Date(Date.now() + SOURCE_POLLING_LEASE_DURATION_MS);
  sourcePollingLeaseTimer = setInterval(() => {
    renewSourcePollingLease()
      .then((renewed) => {
        if (!renewed) {
          stopSchedulingAfterLeaseLoss('Source polling lease was lost; this instance will stop scheduling publisher polls');
          return;
        }
      })
      .catch((error) => {
        if (sourcePollingLeaseExpiresAt && Date.now() < sourcePollingLeaseExpiresAt.getTime()) {
          logger.warn('Source polling lease renewal temporarily failed; retrying before lease expiry', {
            error,
            leaseExpiresAt: sourcePollingLeaseExpiresAt.toISOString(),
          });
          return;
        }
        stopSchedulingAfterLeaseLoss('Source polling lease expired after renewal failures; this instance will stop scheduling publisher polls', error);
      });
  }, SOURCE_POLLING_LEASE_RENEWAL_MS);
  sourcePollingLeaseTimer.unref();

  logger.info('Continuous source polling started', {
    sources: sourceRegistry.length,
    pollIntervalMs: POLL_INTERVAL_MS,
    concurrency: SOURCE_POLL_CONCURRENCY,
    domainConcurrency: SOURCE_DOMAIN_CONCURRENCY,
    leaseOwner: sourcePollingOwner,
  });
  scheduleMetricsPublish();
  sourceCheckTimer = setInterval(() => {
    processManualSourceChecks();
  }, 2000);
  sourceCheckTimer.unref();
  webhookDeliveryTimer = setInterval(() => {
    processWebhookDeliveryQueue();
  }, 2000);
  webhookDeliveryTimer.unref();
  for (const source of sourceRegistry) {
    enqueueSourcePoll(source);
    const timer = setInterval(() => {
      if (inFlightSources.has(source.id) || queuedSources.has(source.id)) {
        logger.debug('Publisher poll skipped because its previous request is still running or queued', { source: source.name });
        return;
      }
      enqueueSourcePoll(source);
    }, POLL_INTERVAL_MS);
    timer.unref();
    sourcePollingTimers.set(source.id, timer);
  }
  queueRecentArticlesForIntelligence().catch(retryStartupRecovery);
  return true;
}

async function stopSourcePolling() {
  stopped = true;
  if (sourcePollingLeaseTimer) clearInterval(sourcePollingLeaseTimer);
  sourcePollingLeaseTimer = null;
  if (sourceCheckTimer) clearInterval(sourceCheckTimer);
  sourceCheckTimer = null;
  if (webhookDeliveryTimer) clearInterval(webhookDeliveryTimer);
  webhookDeliveryTimer = null;
  for (const timer of sourcePollingTimers.values()) clearInterval(timer);
  sourcePollingTimers.clear();
  sourcePollQueue.length = 0;
  queuedSources.clear();
  if (intelligenceTimer) clearTimeout(intelligenceTimer);
  if (recoveryRetryTimer) clearTimeout(recoveryRetryTimer);
  recoveryRetryTimer = null;
  await intelligenceQueue;
  while (activePolls > 0 || sourceCheckProcessing || webhookDeliveryProcessing) await wait(100);
  await SchedulerLease.updateOne(
    { _id: SOURCE_POLLING_LEASE_ID, owner: sourcePollingOwner },
    { $set: { lease_until: new Date() } }
  ).catch((error) => logger.error('Failed to release source polling lease', { error }));
  logger.info('Continuous source polling stopped', { activePolls });
}

function getSourcePollingStatus() {
  return {
    started,
    stopped,
    sourceCount: sourceRegistry.length,
    activePolls,
    inFlightSources: [...inFlightSources],
    pendingIntelligenceArticles: pendingArticleIds.size,
    mongoPersistence: getMongoPersistenceStatus(),
    pollIntervalMs: POLL_INTERVAL_MS,
    sourcePollConcurrency: SOURCE_POLL_CONCURRENCY,
    sourceDomainConcurrency: SOURCE_DOMAIN_CONCURRENCY,
    activeDomains: Object.fromEntries(activeDomains),
    queuedSources: sourcePollQueue.length,
  };
}


async function getDistributedSourcePollingStatus() {
  const lease = await SchedulerLease.findById(SOURCE_POLLING_LEASE_ID)
    .select('owner lease_until acquired_at polling_metrics')
    .lean();
  const leaseActive = Boolean(lease && new Date(lease.lease_until).getTime() > Date.now());
  const isLocalOwner = leaseActive && lease.owner === sourcePollingOwner;
  return {
    ...getSourcePollingStatus(),
    started: leaseActive,
    activePolls: isLocalOwner ? activePolls : null,
    inFlightSources: isLocalOwner ? [...inFlightSources] : null,
    pendingIntelligenceArticles: isLocalOwner ? pendingArticleIds.size : (lease?.polling_metrics?.pendingIntelligenceArticles ?? null),
    mongoPersistence: isLocalOwner ? getMongoPersistenceStatus() : (lease?.polling_metrics?.mongoPersistence ?? null),
    activePolls: isLocalOwner ? activePolls : (lease?.polling_metrics?.activePolls ?? null),
    activeDomains: isLocalOwner ? Object.fromEntries(activeDomains) : (lease?.polling_metrics?.activeDomains ?? null),
    inFlightSources: isLocalOwner ? [...inFlightSources] : (lease?.polling_metrics?.inFlightSources ?? null),
    intelligenceStage: lease?.polling_metrics?.intelligenceStage ?? (isLocalOwner ? intelligenceStage : null),
    lastQueueTriggeredAt: lease?.polling_metrics?.lastQueueTriggeredAt ?? null,
    lastBatchStartedAt: lease?.polling_metrics?.lastBatchStartedAt ?? null,
    lastBatchCompletedAt: lease?.polling_metrics?.lastBatchCompletedAt ?? null,
    lastBatchFailedAt: lease?.polling_metrics?.lastBatchFailedAt ?? null,
    lastBatchError: lease?.polling_metrics?.lastBatchError ?? null,
    metricsUpdatedAt: lease?.polling_metrics?.metricsUpdatedAt ?? null,
    leaseActive,
    leaseUntil: lease?.lease_until || null,
    owner: leaseActive ? lease.owner : null,
  };
}

module.exports = { startSourcePolling, stopSourcePolling, getSourcePollingStatus, getDistributedSourcePollingStatus, processIntelligenceQueue, processManualSourceChecks };
