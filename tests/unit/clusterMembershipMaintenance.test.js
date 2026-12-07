const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { inspectClusterMembership } = require('../../scripts/repairNewsClusterMembership');

test('membership diagnostics report duplicates without proposing membership changes', () => {
  const diagnostics = inspectClusterMembership([
    {
      _id: 'cluster-a',
      cluster_id: 'cluster-a',
      articles: [{ article_id: 'article-1' }, { article_id: 'article-2' }],
    },
    {
      _id: 'cluster-b',
      cluster_id: 'cluster-b',
      articles: [{ article_id: 'article-1' }],
    },
    {
      _id: 'cluster-empty',
      cluster_id: 'cluster-empty',
      articles: [],
    },
  ]);

  assert.equal(diagnostics.duplicateArticleIdCount, 1);
  assert.equal(diagnostics.duplicateOccurrences, 1);
  assert.equal(diagnostics.emptyClusterCount, 1);
  assert.deepEqual(diagnostics.duplicateArticleIds[0], {
    article_id: 'article-1',
    occurrences: 2,
    clusters: ['cluster-a', 'cluster-b'],
  });
  assert.equal('updates' in diagnostics, false);
  assert.equal('deleteIds' in diagnostics, false);
});

test('repair command refuses --apply before connecting to MongoDB', () => {
  const script = path.join(__dirname, '../../scripts/repairNewsClusterMembership.js');
  const result = spawnSync(process.execPath, [script, '--apply'], {
    encoding: 'utf8',
    env: { ...process.env, MONGODB_URI: '' },
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /--apply is disabled/);
  assert.match(result.stderr, /No database connection was opened/);
});

test('collection reset refuses to run without explicit destructive confirmation', () => {
  const script = path.join(__dirname, '../../scripts/resetNewsCollections.js');
  const result = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: { ...process.env, MONGODB_URI: '' },
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Refusing to reset news collections/);
  assert.match(result.stderr, /permanently deletes all latest articles and news clusters/);
});
