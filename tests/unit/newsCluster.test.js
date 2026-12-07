const test = require('node:test');
const assert = require('node:assert/strict');
const { _test } = require('../../utils/newsCluster');

const { clusterArticles, clusterWithExtractor, preprocessText } = _test;

function article(articleId, sourceId) {
  return {
    article_id: articleId,
    source_id: sourceId,
    title: `Story ${articleId}`,
    description: 'A news story',
  };
}

function memberships(clusters) {
  return clusters
    .map((cluster) => cluster.map((item) => item.article_id).sort())
    .sort((left, right) => left.join('|').localeCompare(right.join('|')));
}

test('normalizes article text without removing words or whitespace', () => {
  assert.equal(
    preprocessText('Ghana Parliament approves new budget!'),
    'ghana parliament approves new budget'
  );
});

test('produces identical cluster memberships when input article order changes', () => {
  const articles = [
    article('article-c', 'source-c'),
    article('article-a', 'source-a'),
    article('article-b', 'source-b'),
  ];
  const embeddingsById = {
    'article-a': [1, 0],
    'article-b': [0.99, 0.01],
    'article-c': [0, 1],
  };
  const first = clusterArticles(
    articles,
    articles.map((item) => embeddingsById[item.article_id]),
    0.7
  );
  const reversed = [...articles].reverse();
  const second = clusterArticles(
    reversed,
    reversed.map((item) => embeddingsById[item.article_id]),
    0.7
  );

  assert.deepEqual(memberships(first), memberships(second));
  assert.deepEqual(memberships(first), [['article-a', 'article-b'], ['article-c']]);
});

test('does not persist a single-article fallback when embedding extraction fails', async () => {
  const articles = [article('article-a', 'source-a')];
  const extractor = async () => {
    throw new Error('model unavailable');
  };

  await assert.rejects(
    clusterWithExtractor(articles, 0.7, extractor),
    /model unavailable/
  );
});

test('rejects invalid embedding output instead of producing misleading clusters', async () => {
  const articles = [article('article-a', 'source-a')];
  const extractor = async () => ({});

  await assert.rejects(
    clusterWithExtractor(articles, 0.7, extractor),
    /invalid embedding/
  );
});
