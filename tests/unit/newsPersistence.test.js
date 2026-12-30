const test = require('node:test');
const assert = require('node:assert/strict');
const {
  prepareClusters,
  stableClusterId,
  createArticleSlug,
  persistNewsClusters,
  persistNewsClustersIncremental,
} = require('../../services/articles/newsPersistence');

function article(articleId, title = 'Same story', extra = {}) {
  return {
    article_id: articleId,
    title,
    source_id: `source-${articleId}`,
    relevance_score: 1,
    description: 'Story description',
    ...extra,
  };
}

function embeddingExtractor() {
  return async () => ({ data: [1, 0, 0] });
}

test('prepares clusters with one occurrence of each article identity', () => {
  const first = article('article-1');
  const duplicate = article('article-1', 'Better story', { content: 'More complete content' });
  const second = article('article-2');
  const prepared = prepareClusters([[first, duplicate], [duplicate, second]]);
  assert.deepEqual(prepared.map((cluster) => cluster.articles.map((item) => item.article_id)), [
    ['article-1'],
    ['article-2'],
  ]);
  assert.equal(prepared[0].articles[0].title, 'Better story');
});

test('uses stable cluster IDs regardless of article order', () => {
  const first = article('article-1');
  const second = article('article-2');
  assert.equal(stableClusterId([first, second]), stableClusterId([second, first]));
});

test('creates different unique slugs for different articles with the same title', () => {
  assert.notEqual(createArticleSlug(article('article-1')), createArticleSlug(article('article-2')));
});

test('never removes or moves an article from its existing cluster', async () => {
  const existing = {
    _id: 'old-cluster',
    cluster_id: 'old-cluster',
    representative_title: 'Same story',
    articles: [
      { article_id: 'article-1', title: 'Same story', slug: createArticleSlug(article('article-1')) },
      { article_id: 'article-old', title: 'Older story', slug: createArticleSlug(article('article-old')) },
    ],
  };
  const writes = [];
  const model = {
    find() { return { lean: async () => [existing] }; },
    async bulkWrite(operations) {
      writes.push(...operations);
      return { upsertedCount: 0, modifiedCount: 0, matchedCount: operations.length };
    },
    async updateOne() {
      throw new Error('An already-assigned article must not be appended again');
    },
  };

  const result = await persistNewsClusters(model, [[article('article-1')]]);

  assert.equal(writes.length, 0);
  assert.deepEqual(existing.articles.map((item) => item.article_id), ['article-1', 'article-old']);
  assert.equal(result.detached, 0);
  assert.equal(result.removed, 0);
  assert.equal(result.skipped, 1);
});

test('appends a new matching article without replacing existing cluster members', async () => {
  const existing = {
    _id: 'stable-cluster',
    cluster_id: 'stable-cluster',
    representative_title: 'Same story',
    anchor_embedding: [1, 0, 0],
    source_ids: ['existing-source'],
    articles: [{
      article_id: 'existing-article',
      title: 'Same story',
      description: 'Story description',
      source_id: 'existing-source',
      slug: createArticleSlug(article('existing-article')),
    }],
  };
  const writes = [];
  const model = {
    find(filter) {
      const results = filter?.$text ? [existing] : [existing];
      return {
        sort() { return this; },
        limit() { return this; },
        maxTimeMS() { return this; },
        lean: async () => results,
      };
    },
    async bulkWrite(operations) {
      writes.push(...operations);
      return { matchedCount: operations.length, modifiedCount: operations.length, upsertedCount: 0 };
    },
  };

  const result = await persistNewsClusters(model, [[article('new-article')]], {
    embeddingExtractor: embeddingExtractor(),
    matchThreshold: 0.7,
  });

  assert.equal(writes.length, 1);
  assert.equal(writes[0].updateOne.filter.cluster_id, 'stable-cluster');
  assert.equal(writes[0].updateOne.filter['articles.article_id'].$ne, 'new-article');
  assert.equal(writes[0].updateOne.update.$push.articles.article_id, 'new-article');
  assert.equal(result.updated, 1);
  assert.equal(result.detached, 0);
  assert.equal(result.removed, 0);
});

test('limits matching reads to text-indexed candidates instead of scanning all clusters', async () => {
  const incoming = article('incoming-article', 'Government officials announce unprecedented infrastructure investment following parliamentary negotiations today');
  const queries = [];
  const writes = [];
  let sortSpec;
  let limitValue;
  const model = {
    find(filter, projection) {
      queries.push(filter);
      const results = filter?.$text ? [] : [];
      return {
        sort(spec) { sortSpec = spec; return this; },
        limit(value) { limitValue = value; return this; },
        maxTimeMS() { return this; },
        lean: async () => results,
      };
    },
    async bulkWrite(operations) {
      writes.push(...operations);
      return { upsertedCount: 1, modifiedCount: 0, matchedCount: 0 };
    },
  };

  const result = await persistNewsClusters(model, [[incoming]], {
    embeddingExtractor: embeddingExtractor(),
  });

  assert.equal(queries.length, 2);
  assert.ok(queries[1].$text);
  const candidateTerms = queries[1].$text.$search.split(/\s+/);
  assert.ok(candidateTerms.length <= 6);
  assert.ok(candidateTerms.includes('infrastructure'));
  assert.ok(candidateTerms.includes('parliamentary'));
  assert.deepEqual(sortSpec, { score: { $meta: 'textScore' } });
  assert.equal(limitValue, 40);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].updateOne.update.$setOnInsert.anchor_embedding, [1, 0, 0]);
  assert.equal(result.inserted, 1);
  assert.equal(result.detached, 0);
  assert.equal(result.removed, 0);
});

test('splits saturated candidate batches instead of truncating the shared candidate pool', async () => {
  const first = article('article-1', 'Infrastructure investment');
  const second = article('article-2', 'Semiconductor manufacturing');
  const candidateFor = (clusterId, title, sourceId) => ({
    cluster_id: clusterId,
    representative_title: title,
    anchor_embedding: [1, 0, 0],
    source_ids: [sourceId],
    articles: [],
  });
  let candidateQueries = 0;
  const writes = [];
  const model = {
    find(filter) {
      if (filter?.$text) {
        candidateQueries += 1;
        const query = filter.$text.$search;
        const isCombined = query.includes('infrastructure') && query.includes('semiconductor');
        const results = isCombined
          ? [candidateFor('filler', 'Unrelated cluster', 'source-filler')]
          : query.includes('infrastructure')
            ? [candidateFor('cluster-infrastructure', 'Infrastructure investment approved', 'source-a')]
            : [candidateFor('cluster-semiconductor', 'Semiconductor manufacturing expands', 'source-b')];
        return {
          limit() { return this; },
          maxTimeMS() { return this; },
          lean: async () => isCombined ? [...results, ...Array.from({ length: 3 }, (_, index) => candidateFor(`overflow-${index}`, 'Other unrelated', `other-${index}`))] : results,
        };
      }
      return { lean: async () => [] };
    },
    async bulkWrite(operations) {
      writes.push(...operations);
      return { matchedCount: operations.length, modifiedCount: operations.length, upsertedCount: 0 };
    },
  };

  await persistNewsClusters(model, [[first], [second]], {
    embeddingExtractor: embeddingExtractor(),
    candidateBatchSize: 2,
    candidatePoolLimit: 4,
  });

  assert.equal(candidateQueries, 3);
  assert.deepEqual(
    writes.map((operation) => operation.updateOne.filter.cluster_id).sort(),
    ['cluster-infrastructure', 'cluster-semiconductor']
  );
});

test('batches candidate retrieval and routes each group to title-matching clusters', async () => {
  const first = article('article-1', 'Infrastructure investment');
  const second = article('article-2', 'Semiconductor manufacturing');
  const candidates = [
    {
      cluster_id: 'cluster-infrastructure',
      representative_title: 'Infrastructure investment approved',
      anchor_embedding: [1, 0, 0],
      source_ids: ['existing-source-1'],
      articles: [],
    },
    {
      cluster_id: 'cluster-semiconductor',
      representative_title: 'Semiconductor manufacturing expands',
      anchor_embedding: [1, 0, 0],
      source_ids: ['existing-source-2'],
      articles: [],
    },
  ];
  let candidateQueries = 0;
  const writes = [];
  const model = {
    find(filter) {
      if (filter?.$text) {
        candidateQueries += 1;
        assert.match(filter.$text.$search, /infrastructure/);
        assert.match(filter.$text.$search, /semiconductor/);
        return {
          limit() { return this; },
          maxTimeMS() { return this; },
          lean: async () => candidates,
        };
      }
      return { lean: async () => [] };
    },
    async bulkWrite(operations) {
      writes.push(...operations);
      return {
        matchedCount: operations.length,
        modifiedCount: operations.length,
        upsertedCount: 0,
      };
    },
  };

  await persistNewsClusters(model, [[first], [second]], {
    embeddingExtractor: embeddingExtractor(),
    candidateBatchSize: 2,
    candidatePoolLimit: 100,
  });

  assert.equal(candidateQueries, 1);
  assert.deepEqual(
    writes.map((operation) => operation.updateOne.filter.cluster_id).sort(),
    ['cluster-infrastructure', 'cluster-semiconductor']
  );
});

test('coalesces identical candidate searches within one persistence batch', async () => {
  let candidateQueries = 0;
  const model = {
    find(filter) {
      if (filter?.$text) {
        candidateQueries += 1;
        return {
          maxTimeMS() { return this; },
          limit() { return this; },
          lean: async () => [],
        };
      }
      return { lean: async () => [] };
    },
    async bulkWrite(operations) {
      return { upsertedCount: operations.length, modifiedCount: 0, matchedCount: 0 };
    },
  };

  await persistNewsClusters(model, [
    [article('article-1', 'Infrastructure parliamentary investment')],
    [article('article-2', 'Infrastructure parliamentary investment')],
  ], { embeddingExtractor: embeddingExtractor(), candidateQueryConcurrency: 2, candidateBatchSize: 1 });

  assert.equal(candidateQueries, 1);
});

test('fails candidate persistence safely and reports candidate-query failures', async () => {
  const logs = [];
  let writes = 0;
  const logger = {
    info(message) { logs.push(message); },
    error(message) { logs.push(message); },
    debug() {},
    warn() {},
  };
  const model = {
    find(filter) {
      if (filter?.$text) {
        return { lean: async () => { throw new Error('candidate timeout'); } };
      }
      return { lean: async () => [] };
    },
    async bulkWrite() {
      writes += 1;
      throw new Error('Candidate failures must stop persistence before writes');
    },
  };

  await assert.rejects(
    persistNewsClusters(model, [[article('article-1', 'Infrastructure parliamentary investment')]], {
      embeddingExtractor: embeddingExtractor(),
      logger,
    }),
    (error) => error.code === 'NEWS_CLUSTER_CANDIDATE_QUERY_FAILED'
  );
  assert.ok(logs.some((line) => /Cluster candidate query failed/.test(line)));
  assert.equal(writes, 0);
});

test('concurrent candidate searches respect configured concurrency', async () => {
  let active = 0;
  let peakActive = 0;
  const model = {
    find(filter) {
      if (filter?.$text) {
        return {
          sort() { return this; },
          limit() { return this; },
          maxTimeMS() { return this; },
          lean: async () => {
            active += 1;
            peakActive = Math.max(peakActive, active);
            await new Promise((resolve) => setTimeout(resolve, 10));
            active -= 1;
            return [];
          },
        };
      }
      return { lean: async () => [] };
    },
    async bulkWrite(operations) {
      return { upsertedCount: operations.length, modifiedCount: 0, matchedCount: 0 };
    },
  };

  await persistNewsClusters(model, [
    [article('article-1', 'Infrastructure parliamentary investment')],
    [article('article-2', 'Meteorological atmospheric pressure')],
    [article('article-3', 'Technological semiconductor manufacturing')],
  ], { embeddingExtractor: embeddingExtractor(), candidateQueryConcurrency: 2, candidateBatchSize: 1 });

  assert.equal(peakActive, 2);
});

test('creates a new cluster for articles with no existing cluster to match', async () => {
  const writes = [];
  const model = {
    find() { return { lean: async () => [] }; },
    async bulkWrite(operations) {
      writes.push(...operations);
      return { upsertedCount: 1, modifiedCount: 0, matchedCount: 0 };
    },
  };

  const result = await persistNewsClusters(model, [[article('new-article')]], {
    embeddingExtractor: embeddingExtractor(),
  });

  assert.equal(writes.length, 1);
  assert.equal(writes[0].updateOne.upsert, true);
  assert.equal(writes[0].updateOne.update.$setOnInsert.articles[0].article_id, 'new-article');
  assert.equal(result.inserted, 1);
  assert.equal(result.detached, 0);
  assert.equal(result.removed, 0);
});

test('incremental persistence uses the same immutable membership rules', async () => {
  const existing = {
    _id: 'stable-cluster',
    cluster_id: 'stable-cluster',
    representative_title: 'Same story',
    articles: [{ article_id: 'article-1', title: 'Same story', slug: createArticleSlug(article('article-1')) }],
  };
  let updateCalls = 0;
  const model = {
    find() { return { lean: async () => [existing] }; },
    async updateOne() { updateCalls += 1; return { matchedCount: 0, modifiedCount: 0 }; },
    async bulkWrite() { throw new Error('No new cluster should be written'); },
  };

  const result = await persistNewsClustersIncremental(model, [[article('article-1')]]);

  assert.equal(updateCalls, 0);
  assert.equal(result.detached, 0);
  assert.equal(result.removed, 0);
  assert.equal(result.skipped, 1);
});

test('rejects a stored slug owned by a different article before writing', async () => {
  const incoming = article('incoming-article');
  const writes = [];
  const model = {
    find() {
      return { lean: async () => [{
        _id: 'legacy-cluster',
        cluster_id: 'legacy-cluster',
        articles: [{
          article_id: 'different-article',
          title: incoming.title,
          slug: createArticleSlug(incoming),
        }],
      }] };
    },
    async bulkWrite(operations) { writes.push(...operations); },
  };

  await assert.rejects(
    persistNewsClusters(model, [[incoming]]),
    (error) => error.code === 'NEWS_SLUG_CONFLICT'
  );
  assert.equal(writes.length, 0);
});

test('rejects concurrent persistence when another worker owns the membership lease', async () => {
  const model = {
    db: {},
    find() { throw new Error('News lookup must not run without the lease'); },
  };
  const leaseModel = {
    findOneAndUpdate() { return { lean: async () => null }; },
    async create() {
      const error = new Error('duplicate lease');
      error.code = 11000;
      throw error;
    },
  };

  await assert.rejects(
    persistNewsClusters(model, [[article('article-1')]], { leaseModel }),
    (error) => error.code === 'NEWS_CLUSTER_PERSISTENCE_BUSY'
  );
});

test('checks upstream lease ownership before beginning cluster persistence', async () => {
  const model = {
    db: {},
    find() {
      throw new Error('Cluster lookup must not run after upstream lease loss');
    },
  };
  const leaseModel = {
    findOneAndUpdate() {
      return { lean: async () => ({ owner: 'test-owner' }) };
    },
    async create() {
      return { owner: 'test-owner' };
    },
    async updateOne() {
      return { matchedCount: 1 };
    },
  };
  const error = new Error('source polling lease lost');
  error.code = 'NEWS_SOURCE_POLLING_LEASE_LOST';

  await assert.rejects(
    persistNewsClusters(model, [[article('article-1')]], {
      leaseModel,
      assertLease() { throw error; },
    }),
    (received) => received === error
  );
});

test('stops before the next cluster batch when lease ownership is lost', async () => {
  let leaseChecks = 0;
  const writes = [];
  const model = {
    find() {
      return {
        maxTimeMS() { return this; },
        limit() { return this; },
        lean: async () => [],
      };
    },
    async bulkWrite(operations) {
      writes.push(...operations);
      return { upsertedCount: operations.length, modifiedCount: 0, matchedCount: 0 };
    },
  };
  await assert.rejects(
    persistNewsClusters(model, [
      [article('article-1', 'Infrastructure parliamentary investment')],
      [article('article-2', 'Semiconductor manufacturing expansion')],
    ], {
      skipPersistenceLease: true,
      embeddingExtractor: embeddingExtractor(),
      batchSize: 1,
      candidateBatchSize: 1,
      assertLease() {
        leaseChecks += 1;
        if (leaseChecks === 4) {
          const error = new Error('lease ownership lost');
          error.code = 'NEWS_CLUSTER_PERSISTENCE_LEASE_LOST';
          throw error;
        }
      },
    }),
    (error) => error.code === 'NEWS_CLUSTER_PERSISTENCE_LEASE_LOST'
  );
  assert.equal(writes.length, 1);
  assert.equal(leaseChecks, 4);
});
