const test = require('node:test');
const assert = require('node:assert/strict');
const SourceCheckRequest = require('../../models/sourceCheckRequest.model');

test('source check requests have a durable status queue and bounded retention', () => {
  assert.equal(SourceCheckRequest.collection.collectionName, 'source_check_requests');
  assert.deepEqual(SourceCheckRequest.schema.path('status').enumValues, ['pending', 'running', 'completed', 'failed']);
  const indexes = SourceCheckRequest.schema.indexes();
  assert.ok(indexes.some(([fields]) => fields.status === 1 && fields.requested_at === 1));
  assert.ok(indexes.some(([fields, options]) => fields.expires_at === 1 && options.expireAfterSeconds === 0));
});
