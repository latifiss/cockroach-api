const test = require('node:test');
const assert = require('node:assert/strict');
const News = require('../../models/news.model');
const { getNewsFeed } = require('../../controllers/news/feed.controller');

function createResponse() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return value; },
  };
}

test('loads only the requested feed page and aggregates totals in MongoDB', async () => {
  const originalFind = News.find;
  const originalAggregate = News.aggregate;
  const query = {
    sortOptions: null,
    skipValue: null,
    limitValue: null,
    maxTimeMs: null,
    projection: null,
    sort(value) { this.sortOptions = value; return this; },
    skip(value) { this.skipValue = value; return this; },
    limit(value) { this.limitValue = value; return this; },
    maxTimeMS(value) { this.maxTimeMs = value; return this; },
    lean() { return Promise.resolve([{
      cluster_id: 'cluster-2',
      representative_title: 'Stored title',
      average_relevance: 7,
      articles: [
        { article_id: 'article-3', title: ' Third headline\n', relevance_score: 8 },
        { article_id: 'article-4', title: 'Fourth headline', relevance_score: 6 },
      ],
    }]); },
  };
  let aggregationPipeline;
  let aggregationOptions;
  News.find = (filter, projection) => {
    assert.deepEqual(filter, {});
    query.projection = projection;
    return query;
  };
  News.aggregate = (pipeline) => {
    aggregationPipeline = pipeline;
    return {
      option(value) { aggregationOptions = value; return this; },
      then(resolve, reject) {
        return Promise.resolve([{
          total_clusters: 12,
          total_articles: 31,
          last_updated: new Date('2026-12-29T10:00:00.000Z'),
        }]).then(resolve, reject);
      },
    };
  };

  try {
    const res = createResponse();
    await getNewsFeed({ query: { page: '3', limit: '5' } }, res);

    assert.deepEqual(query.projection, {
      cluster_id: 1,
      articles: 1,
      representative_title: 1,
      average_relevance: 1,
    });
    assert.deepEqual(query.sortOptions, { average_relevance: -1, updatedAt: -1 });
    assert.equal(query.skipValue, 10);
    assert.equal(query.limitValue, 5);
    assert.ok(query.maxTimeMs >= 1000);
    assert.deepEqual(aggregationPipeline, [{
      $group: {
        _id: null,
        total_clusters: { $sum: 1 },
        total_articles: { $sum: { $size: { $ifNull: ['$articles', []] } } },
        last_updated: { $max: '$updatedAt' },
      },
    }]);
    assert.ok(aggregationOptions.maxTimeMS >= 1000);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.clustered_count, 12);
    assert.equal(res.body.total_clusters, 12);
    assert.equal(res.body.total_articles, 31);
    assert.equal(res.body.page, 3);
    assert.equal(res.body.per_page, 5);
    assert.equal(res.body.clusters.length, 1);
    assert.equal(res.body.clusters[0].cluster_id, 'cluster-2');
    assert.equal(res.body.clusters[0].size, 2);
    assert.equal(res.body.clusters[0].articles[0].title, 'Third headline');
  } finally {
    News.find = originalFind;
    News.aggregate = originalAggregate;
  }
});

test('clamps page size and falls back to an empty feed summary', async () => {
  const originalFind = News.find;
  const originalAggregate = News.aggregate;
  let skipValue;
  let limitValue;
  News.find = () => ({
    sort() { return this; },
    skip(value) { skipValue = value; return this; },
    limit(value) { limitValue = value; return this; },
    maxTimeMS() { return this; },
    lean: async () => [],
  });
  News.aggregate = () => Promise.resolve([]);

  try {
    const res = createResponse();
    await getNewsFeed({ query: { page: '0', limit: '9999' } }, res);
    assert.equal(skipValue, 0);
    assert.equal(limitValue, 200);
    assert.equal(res.body.page, 1);
    assert.equal(res.body.per_page, 200);
    assert.equal(res.body.total_clusters, 0);
    assert.equal(res.body.total_articles, 0);
    assert.deepEqual(res.body.clusters, []);
  } finally {
    News.find = originalFind;
    News.aggregate = originalAggregate;
  }
});

test('returns a safe server error when the persisted feed query fails', async () => {
  const originalFind = News.find;
  const originalAggregate = News.aggregate;
  News.find = () => ({
    sort() { return this; },
    skip() { return this; },
    limit() { return this; },
    maxTimeMS() { return this; },
    lean: async () => { throw new Error('database unavailable'); },
  });
  News.aggregate = () => Promise.resolve([]);

  try {
    const res = createResponse();
    await getNewsFeed({ query: {} }, res);
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, { error: 'Server error' });
  } finally {
    News.find = originalFind;
    News.aggregate = originalAggregate;
  }
});
