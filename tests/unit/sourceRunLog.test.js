const test = require('node:test');
const assert = require('node:assert/strict');
const SourceRunLog = require('../../models/sourceRunLog.model');

test('source run logs retain per-source metrics and expire by explicit retention policy', () => {
  const indexes = SourceRunLog.schema.indexes();
  assert.equal(SourceRunLog.collection.collectionName, 'source_run_logs');
  assert.ok(indexes.some(([fields]) => fields.source_id === 1 && fields.started_at === -1));
  assert.ok(indexes.some(([fields, options]) => fields.expires_at === 1 && options.expireAfterSeconds === 0));
  assert.ok(SourceRunLog.schema.path('fetched_count'));
  assert.ok(SourceRunLog.schema.path('rejected_count'));
  assert.ok(SourceRunLog.schema.path('duplicate_count'));
  assert.deepEqual(SourceRunLog.schema.path('stage').enumValues, ['collection', 'normalization', 'persistence', 'completed']);
});
