const crypto = require('crypto');
const { generateMetaDescription } = require('../../utils/helpers');
const { createCanonicalArticleSlug } = require('./canonicalArticle');
const { getRepresentativeTitle } = require('../../utils/representativeTitle');
const { bulkWriteInBatches } = require('../../utils/bulkWrite');
const SchedulerLease = require('../../models/schedulerLease.model');
const CLUSTER_DB_OPERATION_MAX_TIME_MS = 30000;

function articleCompleteness(article) {
  return ['description', 'content', 'image_url', 'canonical_url', 'published_at'].reduce(
    (score, field) => score + (article[field] ? 1 : 0),
    0
  );
}

function stableClusterId(cluster) {
  const identities = cluster.map((article) => String(article.article_id)).sort().join('|');
  return crypto.createHash('sha256').update(identities).digest('hex').slice(0, 32);
}

function createArticleSlug(article) {
  return article.slug || createCanonicalArticleSlug(article);
}

function createLegacyArticleSlug(article, documentId, index) {
  const title = String(article.title || 'legacy-article');
  const source = String(article.source_name || article.source_id || 'unknown-source');
  const identity = article.article_id ? String(article.article_id) : `${documentId}:${index}`;
  const identityHash = crypto.createHash('sha256').update(`${identity}:${documentId}:${index}`).digest('hex').slice(0, 16);
  const { generateSlug } = require('../../utils/helpers');
  return `${generateSlug(title).slice(0, 100) || 'legacy-article'}-${generateSlug(source).slice(0, 40) || 'unknown-source'}-${identityHash}`;
}

function prepareClusters(clusters) {
  const assignedArticles = new Set();
  const prepared = [];

  for (const cluster of clusters) {
    if (!Array.isArray(cluster) || cluster.length === 0) continue;
    const articlesById = new Map();

    for (const article of cluster) {
      if (!article?.article_id || !article?.title) continue;
      const id = String(article.article_id);
      if (assignedArticles.has(id)) continue;
      const existing = articlesById.get(id);
      if (!existing || articleCompleteness(article) > articleCompleteness(existing)) {
        articlesById.set(id, article);
      }
    }

    const sorted = [...articlesById.values()].sort(
      (left, right) => (right.relevance_score || 0) - (left.relevance_score || 0)
    );
    if (!sorted.length) continue;

    for (const article of sorted) assignedArticles.add(String(article.article_id));

    const articles = sorted.map((article, index) => ({
      ...article,
      published_at: article.published_at || new Date(),
      slug: createArticleSlug(article),
      meta: article.meta || generateMetaDescription(article),
      article_type: index === 0 ? 'main' : 'sub',
      isFirstParty: false,
      isBreaking: false,
      has_image: Boolean(article.has_image || article.image_url),
      source_link: article.source_link || article.canonical_url || article.link || '',
      source_tags: article.source_tags || [],
    }));

    prepared.push({
      clusterId: stableClusterId(sorted),
      articles,
      representativeTitle: getRepresentativeTitle(sorted) || sorted[0].title,
      averageRelevance: Number((
        sorted.reduce((sum, article) => sum + (article.relevance_score || 0), 0) / sorted.length
      ).toFixed(3)),
    });
  }

  return prepared;
}

function findIncomingSlugConflicts(prepared) {
  const slugs = new Map();
  for (const cluster of prepared) {
    for (const article of cluster.articles) {
      const existingId = slugs.get(article.slug);
      if (existingId && existingId !== String(article.article_id)) {
        const error = new Error(`Incoming articles generated the same slug: ${article.slug}`);
        error.code = 'NEWS_SLUG_CONFLICT';
        error.slugConflicts = [{ slug: article.slug, articleIds: [existingId, String(article.article_id)] }];
        throw error;
      }
      slugs.set(article.slug, String(article.article_id));
    }
  }
}

function findStoredSlugConflicts(existingDocuments, incomingIds, incomingSlugs) {
  const conflicts = [];
  for (const document of existingDocuments) {
    for (const article of document.articles || []) {
      if (!incomingSlugs.has(article.slug)) continue;
      if (incomingIds.has(String(article.article_id))) continue;
      conflicts.push({
        slug: article.slug,
        existingArticleId: String(article.article_id),
        incomingArticleId: incomingSlugs.get(article.slug),
        clusterId: document.cluster_id,
      });
    }
  }
  return conflicts;
}

async function findLean(query, projection, limit = null) {
  let cursor = query;
  if (typeof cursor.maxTimeMS === 'function') cursor = cursor.maxTimeMS(CLUSTER_DB_OPERATION_MAX_TIME_MS);
  if (limit && typeof cursor.limit === 'function') cursor = cursor.limit(limit);
  if (typeof cursor.lean === 'function') return cursor.lean();
  return cursor;
}

async function runPersistenceStep(options, step, details, operation) {
  const startedAt = Date.now();
  const detailText = Object.entries(details || {})
    .filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value))
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
  const suffix = detailText ? ` ${detailText}` : '';
  options.logger?.info(`Cluster persistence step started [${step}]${suffix}`);
  try {
    const result = await operation();
    options.logger?.info(
      `Cluster persistence step completed [${step}] durationMs=${Date.now() - startedAt}${suffix}`
    );
    return result;
  } catch (error) {
    options.logger?.error(
      `Cluster persistence step failed [${step}] durationMs=${Date.now() - startedAt} error=${error.message || error}${suffix}`
    );
    throw error;
  }
}

async function ensureClusterSearchIndex(News) {
  if (!News.collection || typeof News.collection.createIndex !== 'function') return;
  if (!News._clusterAnchorTextIndexPromise) {
    News._clusterAnchorTextIndexPromise = News.collection.createIndex(
      { representative_title: 'text' },
      { name: 'news_cluster_anchor_text', maxTimeMS: CLUSTER_DB_OPERATION_MAX_TIME_MS }
    ).catch((error) => {
      News._clusterAnchorTextIndexPromise = null;
      throw error;
    });
  }
  await News._clusterAnchorTextIndexPromise;
}

const TITLE_STOP_WORDS = new Set([
  'about', 'after', 'also', 'been', 'before', 'being', 'between', 'could',
  'from', 'have', 'into', 'more', 'other', 'over', 'same', 'said', 'says',
  'that', 'their', 'there', 'these', 'they', 'this', 'through', 'under',
  'were', 'what', 'when', 'where', 'which', 'while', 'with', 'would',
]);

function readPositiveIntegerOption(value, fallback, name) {
  const parsed = value === undefined || value === '' ? fallback : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid ${name}: expected a positive integer`);
  }
  return parsed;
}

function normalizedTitleTerms(title) {
  return [...new Set(String(title || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((term) => term.length > 2 && !TITLE_STOP_WORDS.has(term)))];
}

function searchTerms(article) {
  const terms = normalizedTitleTerms(article.title);
  const distinctiveTerms = new Set(
    [...terms]
      .sort((left, right) => right.length - left.length)
      .slice(0, 6)
  );
  return terms.filter((term) => distinctiveTerms.has(term)).join(' ');
}

async function mapWithConcurrency(items, concurrency, mapper, onProgress) {
  const results = new Array(items.length);
  let nextIndex = 0;
  let completed = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index], index);
      completed += 1;
      onProgress?.(completed, items.length);
    }
  }));
  return results;
}

async function persistNewsClustersAppendOnlyUnlocked(News, clusters, options = {}) {
  if (!News || typeof News.find !== 'function' || typeof News.bulkWrite !== 'function') {
    throw new TypeError('A News model is required');
  }
  if (!Array.isArray(clusters)) throw new TypeError('clusters must be an array');

  const rawArticleCount = clusters.reduce(
    (total, cluster) => total + (Array.isArray(cluster) ? cluster.length : 0),
    0
  );
  const prepared = prepareClusters(clusters);
  const incoming = prepared.flatMap((cluster) => cluster.articles);
  const skipped = rawArticleCount - incoming.length;
  if (!incoming.length) {
    return { attempted: 0, batches: 0, upserted: 0, modified: 0, inserted: 0, updated: 0, matched: 0, skipped, detached: 0, removed: 0 };
  }

  findIncomingSlugConflicts(prepared);

  const incomingIds = incoming.map((article) => String(article.article_id));
  const incomingSlugs = incoming.map((article) => article.slug);
  const assignmentQuery = News.find({
    $or: [
      { 'articles.article_id': { $in: incomingIds } },
      { 'articles.slug': { $in: incomingSlugs } },
    ],
  }, {
    cluster_id: 1,
    'articles.article_id': 1,
    'articles.slug': 1,
  });
  const assignedDocuments = await runPersistenceStep(
    options,
    'find_existing_article_assignments',
    { incomingArticles: incoming.length },
    () => findLean(assignmentQuery)
  );
  const assignedIds = new Set();
  const existingSlugs = new Map();
  for (const document of assignedDocuments) {
    for (const article of document.articles || []) {
      if (article.article_id) assignedIds.add(String(article.article_id));
      if (article.slug) existingSlugs.set(article.slug, String(article.article_id || ''));
    }
  }

  const slugConflicts = [];
  for (const article of incoming) {
    const existingId = existingSlugs.get(article.slug);
    if (existingId && existingId !== String(article.article_id)) {
      slugConflicts.push({ slug: article.slug, existingArticleId: existingId, incomingArticleId: String(article.article_id) });
    }
  }
  if (slugConflicts.length) {
    const error = new Error(`Append-only news persistence stopped: ${slugConflicts.length} stored article slug conflict(s)`);
    error.code = 'NEWS_SLUG_CONFLICT';
    error.slugConflicts = slugConflicts;
    throw error;
  }

  const freshGroups = prepared
    .map((cluster) => ({
      clusterId: cluster.clusterId,
      articles: cluster.articles.filter((article) => !assignedIds.has(String(article.article_id))),
    }))
    .filter((cluster) => cluster.articles.length);
  const duplicateCount = incoming.length - freshGroups.reduce((total, cluster) => total + cluster.articles.length, 0);
  if (!freshGroups.length) {
    return { attempted: prepared.length, batches: 0, upserted: 0, modified: 0, inserted: 0, updated: 0, matched: 0, skipped: skipped + duplicateCount, detached: 0, removed: 0 };
  }

  const { getArticleEmbeddings, _test: { cosineSimilarity } } = require('../../utils/newsCluster');
  const threshold = options.matchThreshold ?? 0.7;
  const startedAt = Date.now();
  await runPersistenceStep(options, 'ensure_text_index', {}, () => ensureClusterSearchIndex(News));

  const groupRepresentatives = freshGroups.map((group) => group.articles[0]);
  const groupEmbeddings = await runPersistenceStep(
    options,
    'generate_incoming_embeddings',
    { groups: groupRepresentatives.length },
    () => getArticleEmbeddings(groupRepresentatives, options.embeddingExtractor)
  );
  const candidateLists = await runPersistenceStep(
    options,
    'load_text_candidates',
    {
      groups: freshGroups.length,
      concurrency: options.candidateQueryConcurrency ?? 4,
      batchSize: options.candidateBatchSize ?? Number(process.env.CLUSTER_CANDIDATE_BATCH_SIZE || 10),
    },
    async () => {
      const candidateQueryStartedAt = Date.now();
      const candidateLimit = readPositiveIntegerOption(
        options.candidateLimit,
        40,
        'CLUSTER_CANDIDATE_LIMIT'
      );
      const candidateQueryConcurrency = readPositiveIntegerOption(
        options.candidateQueryConcurrency,
        4,
        'CLUSTER_CANDIDATE_QUERY_CONCURRENCY'
      );
      const candidateBatchSize = readPositiveIntegerOption(
        options.candidateBatchSize ?? process.env.CLUSTER_CANDIDATE_BATCH_SIZE,
        10,
        'CLUSTER_CANDIDATE_BATCH_SIZE'
      );
      const candidatePoolLimit = readPositiveIntegerOption(
        options.candidatePoolLimit ?? process.env.CLUSTER_CANDIDATE_POOL_LIMIT,
        1000,
        'CLUSTER_CANDIDATE_POOL_LIMIT'
      );
      const candidateBatches = [];

      for (let start = 0; start < freshGroups.length; start += candidateBatchSize) {
        candidateBatches.push(freshGroups.slice(start, start + candidateBatchSize).map((group, offset) => ({
          index: start + offset,
          terms: searchTerms(group.articles[0]),
        })));
      }

      const candidateQueryCache = new Map();
      const candidateFailures = [];
      const projection = {
        cluster_id: 1,
        representative_title: 1,
        anchor_embedding: 1,
        source_ids: 1,
        'articles.source_id': 1,
      };

      const querySingleGroup = (terms) => {
        if (candidateQueryCache.has(terms)) return candidateQueryCache.get(terms);
        const promise = (async () => {
          let query = News.find(
            { $text: { $search: terms } },
            { ...projection, score: { $meta: 'textScore' } }
          );
          if (typeof query.sort === 'function') {
            query = query.sort({ score: { $meta: 'textScore' } });
          }
          return findLean(query, null, candidateLimit);
        })();
        candidateQueryCache.set(terms, promise);
        return promise;
      };

      const rankCandidatesForGroup = (groupTerms, candidates) => {
        const terms = new Set(groupTerms.split(/\s+/).filter(Boolean));
        return candidates
          .map((candidate) => {
            const candidateTerms = new Set(normalizedTitleTerms(candidate.representative_title));
            let overlap = 0;
            for (const term of terms) {
              if (candidateTerms.has(term)) overlap += 1;
            }
            return { candidate, overlap };
          })
          .filter(({ overlap }) => overlap > 0)
          .sort((left, right) => (
            right.overlap - left.overlap
            || String(left.candidate.cluster_id).localeCompare(String(right.candidate.cluster_id))
          ))
          .slice(0, candidateLimit)
          .map(({ candidate }) => candidate);
      };

      const loadCandidateBatch = async (batch) => {
        const searchable = batch.filter((group) => group.terms);
        if (!searchable.length) {
          return batch.map(({ index }) => ({ index, candidates: [] }));
        }
        if (searchable.length === 1) {
          const group = searchable[0];
          const candidates = await querySingleGroup(group.terms);
          return batch.map(({ index }) => ({
            index,
            candidates: index === group.index ? candidates : [],
          }));
        }

        const unionTerms = [...new Set(searchable.flatMap(({ terms }) => terms.split(/\s+/)))];
        let query = News.find(
          { $text: { $search: unionTerms.join(' ') } },
          projection
        );
        const candidates = await findLean(query, null, candidatePoolLimit);

        if (candidates.length >= candidatePoolLimit) {
          const midpoint = Math.ceil(batch.length / 2);
          const left = await loadCandidateBatch(batch.slice(0, midpoint));
          const right = await loadCandidateBatch(batch.slice(midpoint));
          return [...left, ...right];
        }

        const rankedCache = new Map();
        return mapWithConcurrency(batch, 1, async (group) => {
          if (!group.terms) return { index: group.index, candidates: [] };
          if (!rankedCache.has(group.terms)) {
            rankedCache.set(group.terms, rankCandidatesForGroup(group.terms, candidates));
          }
          let groupCandidates = rankedCache.get(group.terms);
          if (!groupCandidates.length) {
            groupCandidates = await querySingleGroup(group.terms);
            rankedCache.set(group.terms, groupCandidates);
          }
          return { index: group.index, candidates: groupCandidates };
        });
      };

      const processedBatches = await mapWithConcurrency(
        candidateBatches,
        candidateQueryConcurrency,
        async (batch, batchIndex) => {
          try {
            return await loadCandidateBatch(batch);
          } catch (error) {
            candidateFailures.push({
              batch: batchIndex + 1,
              groups: batch.length,
              error: error.message || String(error),
            });
            options.logger?.error(
              `Cluster candidate query failed batch=${batchIndex + 1} groups=${batch.length} error=${error.message || error}`
            );
            return batch.map(({ index }) => ({ index, candidates: [] }));
          }
        },
        (completed, total) => {
          if (completed % 5 === 0 || completed === total) {
            options.logger?.info(
              `Cluster candidate batch progress completed=${completed} total=${total} durationMs=${Date.now() - candidateQueryStartedAt}`
            );
          }
        }
      );

      if (candidateFailures.length) {
        const error = new Error(
          `Cluster candidate searches failed (${candidateFailures.length} batches)`
        );
        error.code = 'NEWS_CLUSTER_CANDIDATE_QUERY_FAILED';
        error.failures = candidateFailures;
        throw error;
      }

      const results = new Array(freshGroups.length);
      for (const batchResults of processedBatches) {
        for (const result of batchResults) results[result.index] = result.candidates;
      }

      options.logger?.info(
        `Cluster candidate search completed groups=${freshGroups.length} batches=${candidateBatches.length} singleQueries=${candidateQueryCache.size} durationMs=${Date.now() - candidateQueryStartedAt}`
      );
      return results;
    }
  );

  const candidatesById = new Map();
  const candidateSourcesById = new Map();
  for (const candidates of candidateLists) {
    for (const candidate of candidates) {
      if (!candidate.cluster_id) continue;
      const clusterId = String(candidate.cluster_id);
      candidatesById.set(clusterId, candidate);
      if (!candidateSourcesById.has(clusterId)) candidateSourcesById.set(clusterId, new Set());
      const sources = candidateSourcesById.get(clusterId);
      for (const source of [
        ...(candidate.source_ids || []),
        ...(candidate.articles || []).map((article) => article.source_id).filter(Boolean),
      ]) sources.add(String(source));
    }
  }

  const missingEmbeddings = [...candidatesById.values()].filter(
    (candidate) => !Array.isArray(candidate.anchor_embedding) || !candidate.anchor_embedding.length
  );
  if (missingEmbeddings.length) {
    const anchors = missingEmbeddings.map((candidate) => ({
      title: candidate.representative_title || candidate.articles?.[0]?.title || '',
      description: candidate.articles?.[0]?.description || '',
    }));
    const embeddings = await runPersistenceStep(
      options,
      'generate_legacy_anchor_embeddings',
      { candidates: anchors.length },
      () => getArticleEmbeddings(anchors, options.embeddingExtractor)
    );
    await runPersistenceStep(
      options,
      'backfill_legacy_anchor_embeddings',
      { candidates: missingEmbeddings.length, concurrency: options.embeddingWriteConcurrency ?? 12 },
      () => mapWithConcurrency(missingEmbeddings, options.embeddingWriteConcurrency ?? 12, async (candidate, index) => {
      candidate.anchor_embedding = embeddings[index];
      candidate.source_ids = [...new Set([
        ...(candidate.source_ids || []),
        ...(candidate.articles || []).map((article) => article.source_id).filter(Boolean).map(String),
      ])];
      await News.updateOne(
        { cluster_id: candidate.cluster_id, $or: [{ anchor_embedding: { $exists: false } }, { anchor_embedding: { $size: 0 } }] },
        { $set: { anchor_embedding: candidate.anchor_embedding, source_ids: candidate.source_ids } },
        { maxTimeMS: CLUSTER_DB_OPERATION_MAX_TIME_MS }
      );
      })
    );
  }

  const targets = new Map();
  const newGroups = new Map();
  freshGroups.forEach((group, groupIndex) => {
    const groupSources = group.articles.map((article) => String(article.source_id || article.source_name || '')).filter(Boolean);
    let bestClusterId = null;
    let bestScore = threshold;
    for (const candidate of candidateLists[groupIndex]) {
      const candidateSources = candidateSourcesById.get(String(candidate.cluster_id)) || new Set();
      if (groupSources.some((source) => candidateSources.has(source))) continue;
      const anchorEmbedding = candidate.anchor_embedding || candidatesById.get(String(candidate.cluster_id))?.anchor_embedding;
      const score = cosineSimilarity(groupEmbeddings[groupIndex], anchorEmbedding);
      if (score > bestScore) {
        bestScore = score;
        bestClusterId = candidate.cluster_id;
      }
    }
    if (bestClusterId) {
      if (!targets.has(bestClusterId)) targets.set(bestClusterId, []);
      targets.get(bestClusterId).push(...group.articles);
      const selectedSources = candidateSourcesById.get(String(bestClusterId)) || new Set();
      for (const source of groupSources) selectedSources.add(source);
      candidateSourcesById.set(String(bestClusterId), selectedSources);
    } else {
      newGroups.set(stableClusterId(group.articles), {
        articles: group.articles,
        anchorEmbedding: groupEmbeddings[groupIndex],
        sourceIds: groupSources,
      });
    }
  });
  options.logger?.debug('Cluster candidates resolved', {
    incomingGroups: freshGroups.length,
    candidateClusters: candidatesById.size,
    legacyAnchorsBackfilled: missingEmbeddings.length,
    matchingDurationMs: Date.now() - startedAt,
  });

  let inserted = 0;
  let updated = 0;
  let matched = 0;
  let attempted = 0;
  const appendOperations = [];
  for (const [clusterId, articles] of targets) {
    for (const article of articles) {
      const filter = { cluster_id: clusterId, 'articles.article_id': { $ne: String(article.article_id) } };
      const sourceId = String(article.source_id || article.source_name || '');
      const update = {
        $push: { articles: { ...article, article_type: 'sub' } },
        $inc: { size: 1 },
      };
      if (sourceId) update.$addToSet = { source_ids: sourceId };
      appendOperations.push({ updateOne: { filter, update } });
    }
  }

  const appendStartedAt = Date.now();
  options.logger?.info('Cluster article appends started', {
    targetClusters: targets.size,
    articles: appendOperations.length,
  });

  if (appendOperations.length) {
    const appendResult = await bulkWriteInBatches(News, appendOperations, {
      batchSize: options.appendBatchSize ?? 100,
      maxRetries: options.maxRetries ?? 2,
      retryDelayMs: options.retryDelayMs ?? 500,
      ordered: false,
      maxTimeMS: CLUSTER_DB_OPERATION_MAX_TIME_MS,
      beforeBatch: options.assertLease,
      beforeAttempt: options.assertLease,
      onBatchStart: ({ batch, batches, batchSize }) => {
        options.logger?.info('Cluster append batch started', { batch, batches, batchSize });
      },
      onRetry: ({ batch, batches, attempt, error }) => options.logger?.warn(
        'Retrying cluster append batch',
        { batch, batches, retry: attempt, error: error.message }
      ),
      onBatchComplete: ({ batch, batches, batchSize, totals }) => options.logger?.info(
        'Cluster append batch completed',
        { batch, batches, batchSize, modified: totals.modified, matched: totals.matched }
      ),
    });
    attempted += appendResult.attempted;
    updated += appendResult.modified;
    matched += Math.max(0, appendResult.matched - appendResult.modified);
  }

  options.logger?.info('Cluster article appends completed', {
    attempted,
    updated,
    matched,
    durationMs: Date.now() - appendStartedAt,
  });

  const operations = [...newGroups].map(([clusterId, group]) => {
    const normalized = group.articles.map((article, index) => ({
      ...article,
      article_type: index === 0 ? 'main' : 'sub',
    }));
    const averageRelevance = Number((
      normalized.reduce((sum, article) => sum + (Number(article.relevance_score) || 0), 0) / normalized.length
    ).toFixed(3));
    return {
      updateOne: {
        filter: { cluster_id: clusterId },
        update: {
          $setOnInsert: {
            cluster_id: clusterId,
            size: normalized.length,
            representative_title: getRepresentativeTitle(normalized) || normalized[0].title,
            average_relevance: averageRelevance,
            anchor_embedding: group.anchorEmbedding,
            source_ids: group.sourceIds,
            articles: normalized,
          },
        },
        upsert: true,
      },
    };
  });

  if (operations.length) {
    options.assertLease?.();
    const result = await bulkWriteInBatches(News, operations, {
      batchSize: options.batchSize ?? 100,
      maxRetries: options.maxRetries ?? 2,
      retryDelayMs: options.retryDelayMs ?? 500,
      ordered: false,
      maxTimeMS: CLUSTER_DB_OPERATION_MAX_TIME_MS,
      beforeBatch: options.assertLease,
      beforeAttempt: options.assertLease,
      onRetry: ({ batch, batches, attempt, error }) => options.logger?.warn(
        'Retrying append-only news-cluster batch',
        { batch, batches, retry: attempt, error: error.message }
      ),
      onBatchComplete: ({ batch, batches, batchSize, totals }) => options.logger?.info(
        'Cluster insert batch completed',
        { batch, batches, batchSize, upserted: totals.upserted, matched: totals.matched }
      ),
    });
    inserted += result.upserted;
    matched += result.matched;
    attempted += result.attempted;
  }

  const persistence = {
    attempted,
    batches: operations.length ? Math.ceil(operations.length / (options.batchSize ?? 100)) : 0,
    upserted: inserted,
    modified: updated,
    inserted,
    updated,
    matched,
    skipped: skipped + duplicateCount,
    detached: 0,
    removed: 0,
  };
  options.logger?.debug('Append-only news cluster persistence completed', {
    inserted: persistence.inserted,
    appended: persistence.updated,
    skipped: persistence.skipped,
    attempted: persistence.attempted,
    batches: persistence.batches,
  });
  return persistence;
}

async function persistNewsClustersAppendOnly(News, clusters, options = {}) {
  if (!News?.db || options.skipPersistenceLease) {
    return persistNewsClustersAppendOnlyUnlocked(News, clusters, options);
  }

  const owner = `cluster-persistence-${process.pid}-${crypto.randomUUID()}`;
  const leaseId = 'news-cluster-membership-persistence';
  const leaseDurationMs = options.leaseDurationMs ?? 3 * 60 * 1000;
  const renewalIntervalMs = options.leaseRenewalIntervalMs ?? 60 * 1000;
  const leaseModel = options.leaseModel || SchedulerLease;
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + leaseDurationMs);
  const acquired = await runPersistenceStep(options, 'acquire_cluster_persistence_lease', { leaseId }, () => {
    let query = leaseModel.findOneAndUpdate(
      { _id: leaseId, lease_until: { $lte: now } },
      { $set: { owner, acquired_at: now, lease_until: leaseUntil } },
      { new: true }
    );
    if (typeof query.maxTimeMS === 'function') query = query.maxTimeMS(CLUSTER_DB_OPERATION_MAX_TIME_MS);
    return query.lean();
  });

  let ownsLease = acquired?.owner === owner;
  if (!ownsLease) {
    try {
      await runPersistenceStep(options, 'create_cluster_persistence_lease', { leaseId }, () => leaseModel.create({
        _id: leaseId,
        owner,
        acquired_at: now,
        lease_until: leaseUntil,
      }));
      ownsLease = true;
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
  }

  if (!ownsLease) {
    const error = new Error('News cluster persistence is already running on another worker');
    error.code = 'NEWS_CLUSTER_PERSISTENCE_BUSY';
    throw error;
  }

  let leaseLost = false;
  let renewalInFlight = null;
  const assertLease = () => {
    options.assertLease?.();
    if (leaseLost) {
      const error = new Error('News cluster persistence stopped because its lease was lost');
      error.code = 'NEWS_CLUSTER_PERSISTENCE_LEASE_LOST';
      throw error;
    }
  };
  const renewalTimer = setInterval(() => {
    if (renewalInFlight || leaseLost) return;
    renewalInFlight = leaseModel.updateOne(
      { _id: leaseId, owner, lease_until: { $gt: new Date() } },
      { $set: { lease_until: new Date(Date.now() + leaseDurationMs) } },
      { maxTimeMS: CLUSTER_DB_OPERATION_MAX_TIME_MS }
    ).then((result) => {
      if (!(result.matchedCount || result.n)) leaseLost = true;
    }).catch((error) => {
      leaseLost = true;
      options.logger?.error('News cluster persistence lease renewal failed', { error });
    }).finally(() => {
      renewalInFlight = null;
    });
  }, renewalIntervalMs);
  renewalTimer.unref?.();

  try {
    assertLease();
    return await persistNewsClustersAppendOnlyUnlocked(News, clusters, {
      ...options,
      assertLease,
    });
  } finally {
    clearInterval(renewalTimer);
    if (renewalInFlight) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, options.leaseShutdownWaitMs ?? 5000);
        renewalInFlight.then(
          () => { clearTimeout(timer); resolve(); },
          () => { clearTimeout(timer); resolve(); }
        );
      });
    }
    let releaseTimedOut = false;
    const releasePromise = leaseModel.updateOne(
      { _id: leaseId, owner },
      { $set: { lease_until: new Date() } },
      { maxTimeMS: CLUSTER_DB_OPERATION_MAX_TIME_MS }
    ).catch((error) => {
      options.logger?.error('Failed to release news-cluster persistence lease', { error });
    });
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        releaseTimedOut = true;
        resolve();
      }, options.leaseReleaseWaitMs ?? 5000);
      releasePromise.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    if (releaseTimedOut) {
      options.logger?.warn('Cluster persistence lease release exceeded its shutdown wait; lease will expire automatically', {
        leaseId,
        waitMs: options.leaseReleaseWaitMs ?? 5000,
      });
    }
  }
}

async function persistNewsClusters(News, clusters, options = {}) {
  return persistNewsClustersAppendOnly(News, clusters, options);
}

async function persistNewsClustersLegacy(News, clusters, options = {}) {
  return persistNewsClustersAppendOnly(News, clusters, options);
}

async function persistNewsClustersTransactional(News, clusters, options = {}) {
  return persistNewsClustersAppendOnly(News, clusters, options);
}

async function persistNewsClustersIncremental(News, clusters, options = {}) {
  return persistNewsClustersAppendOnly(News, clusters, options);
}

module.exports = {
  persistNewsClusters,
  persistNewsClustersLegacy,
  persistNewsClustersTransactional,
  persistNewsClustersIncremental,
  persistNewsClustersAppendOnly,
  prepareClusters,
  stableClusterId,
  createArticleSlug,
};
