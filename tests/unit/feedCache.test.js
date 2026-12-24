const test = require('node:test');
const assert = require('node:assert/strict');
const News = require('../../models/news.model');
const { getNewsFeed, updateNewsCache } = require('../../controllers/news/feed.controller');

test('refreshes the feed cache using a projected, batched cursor', async () => {
  const originalFind = News.find;
  const storedClusters = [
    {
      articles: [
        { article_id: 'article-1', title: ' First headline\n', relevance_score: 8 },
        { article_id: 'article-2', title: 'Second headline', relevance_score: 6 },
      ],
    },
    {
      articles: [
        { article_id: 'article-3', title: 'Third headline', relevance_score: 4 },
      ],
    },
  ];
  const query = {
    sortOptions: null,
    maxTimeMs: null,
    diskUse: false,
    projection: null,
    batchSize: null,
    cursorClosed: false,
    sort(value) { this.sortOptions = value; return this; },
    maxTimeMS(value) { this.maxTimeMs = value; return this; },
    allowDiskUse(value) { this.diskUse = value; return this; },
    lean() { return this; },
    cursor(options) {
      this.batchSize = options.batchSize;
      const rows = storedClusters[Symbol.iterator]();
      return {
        async next() { return rows.next(); },
        async return() { query.cursorClosed = true; return { done: true }; },
        [Symbol.asyncIterator]() { return this; },
        async close() { query.cursorClosed = true; },
      };
    },
  };

  News.find = (filter, projection) => {
    query.projection = projection;
    assert.deepEqual(filter, {});
    return query;
  };

  try {
    const cache = await updateNewsCache();
    assert.deepEqual(query.projection, { articles: 1, _id: 0 });
    assert.deepEqual(query.sortOptions, { average_relevance: -1, updatedAt: -1 });
    assert.ok(query.maxTimeMs >= 1000);
    assert.equal(query.diskUse, true);
    assert.equal(query.batchSize, 100);
    assert.equal(query.cursorClosed, true);
    assert.equal(cache.clusters.length, 2);
    assert.equal(cache.clusters.reduce((sum, cluster) => sum + cluster.length, 0), 3);

    let response;
    const res = {
      json(value) { response = value; return value; },
      status(code) { this.statusCode = code; return this; },
    };
    await getNewsFeed({ query: { page: '1', limit: '10' } }, res);

    assert.equal(response.total_clusters, 2);
    assert.equal(response.total_articles, 3);
    assert.equal(response.clusters[0].articles[0].title, 'First headline');
    assert.equal(response.clusters[0].size, 2);
  } finally {
    News.find = originalFind;
  }
});
