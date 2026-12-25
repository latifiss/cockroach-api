const test = require('node:test');
const assert = require('node:assert/strict');
const CollectionRun = require('../../models/collectionRun.model');
const SourceHealth = require('../../models/sourceHealth.model');
const { persistCollectionRun } = require('../../services/operations/collectionPersistence');

test('collection health persistence reads source health in one batched query', async () => {
  const originalCreate = CollectionRun.create;
  const originalFind = SourceHealth.find;
  const originalBulkWrite = SourceHealth.bulkWrite;
  let findCalls = 0;
  let requestedIds = [];

  CollectionRun.create = async (document) => ({ _id: 'run-1', ...document });
  SourceHealth.find = (filter) => {
    findCalls += 1;
    requestedIds = filter.source_id.$in;
    return { async lean() { return [{ source_id: 'source-1', source_name: 'One' }]; } };
  };
  SourceHealth.bulkWrite = async (operations) => ({ ok: 1, operations });

  try {
    const run = {
      sourceCount: 2,
      succeededCount: 1,
      failedCount: 1,
      articleCount: 3,
      startedAt: new Date('2026-01-01T00:00:00.000Z'),
      completedAt: new Date('2026-01-01T00:00:01.000Z'),
      durationMs: 1000,
      results: [
        { sourceId: 'source-1', sourceName: 'One', status: 'succeeded', attempts: 1, startedAt: new Date(), completedAt: new Date(), durationMs: 1, articleCount: 3 },
        { sourceId: 'source-2', sourceName: 'Two', status: 'failed', attempts: 2, startedAt: new Date(), completedAt: new Date(), durationMs: 2, articleCount: 0, error: { code: 'TIMEOUT', message: 'timed out' } },
      ],
    };

    await persistCollectionRun(run);

    assert.equal(findCalls, 1);
    assert.deepEqual(requestedIds.sort(), ['source-1', 'source-2']);
  } finally {
    CollectionRun.create = originalCreate;
    SourceHealth.find = originalFind;
    SourceHealth.bulkWrite = originalBulkWrite;
  }
});
