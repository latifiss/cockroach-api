const test = require('node:test');
const assert = require('node:assert/strict');
const SourceCheckRequest = require('../../models/sourceCheckRequest.model');
const SourcePolicy = require('../../models/sourcePolicy.model');
const { sourceRegistry } = require('../../services/collection');
const { requestSourceCheck, getSourceCheckRequest } = require('../../controllers/operations.controller');

function createResponse() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

test('source check request queues one immediate check for a configured source', async () => {
  const originalFindOne = SourceCheckRequest.findOne;
  const originalPolicyFindOne = SourcePolicy.findOne;
  const originalCreate = SourceCheckRequest.create;
  const source = sourceRegistry[0];
  let created;
  SourcePolicy.findOne = () => ({ select() { return this; }, lean: async () => null });
  SourceCheckRequest.findOne = () => ({ lean: async () => null });
  SourceCheckRequest.create = async (value) => {
    created = value;
    return value;
  };
  try {
    const res = createResponse();
    await requestSourceCheck({ params: { sourceId: source.id } }, res);
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.data.source_id, source.id);
    assert.equal(res.body.data.status, 'pending');
    assert.equal(created.source_id, source.id);
    assert.ok(created.expires_at instanceof Date);
  } finally {
    SourceCheckRequest.findOne = originalFindOne;
    SourcePolicy.findOne = originalPolicyFindOne;
    SourceCheckRequest.create = originalCreate;
  }
});

test('source check request prevents duplicate pending checks', async () => {
  const originalFindOne = SourceCheckRequest.findOne;
  const originalPolicyFindOne = SourcePolicy.findOne;
  SourcePolicy.findOne = () => ({ select() { return this; }, lean: async () => null });
  SourceCheckRequest.findOne = () => ({
    lean: async () => ({ request_id: 'existing-check', status: 'pending' }),
  });
  try {
    const res = createResponse();
    await requestSourceCheck({ params: { sourceId: sourceRegistry[0].id } }, res);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.request_id, 'existing-check');
  } finally {
    SourceCheckRequest.findOne = originalFindOne;
    SourcePolicy.findOne = originalPolicyFindOne;
  }
});

test('source check request rejects unknown source IDs', async () => {
  const res = createResponse();
  await requestSourceCheck({ params: { sourceId: 'not-configured' } }, res);
  assert.equal(res.statusCode, 404);
});

test('source check status is returned by request ID', async () => {
  const originalFindOne = SourceCheckRequest.findOne;
  SourceCheckRequest.findOne = () => ({
    lean: async () => ({ request_id: 'check-1', status: 'completed', result_status: 'succeeded' }),
  });
  try {
    const res = createResponse();
    await getSourceCheckRequest({ params: { requestId: 'check-1' } }, res);
    assert.equal(res.body.data.status, 'completed');
    assert.equal(res.body.data.result_status, 'succeeded');
  } finally {
    SourceCheckRequest.findOne = originalFindOne;
  }
});


test('source check request cannot bypass a blocked publisher policy', async () => {
  const originalFindOne = SourcePolicy.findOne;
  SourcePolicy.findOne = () => ({ select() { return this; }, lean: async () => ({ permission_status: 'blocked' }) });
  try {
    const res = createResponse();
    await requestSourceCheck({ params: { sourceId: sourceRegistry[0].id } }, res);
    assert.equal(res.statusCode, 409);
    assert.match(res.body.error, /blocked by its publisher permission policy/);
  } finally {
    SourcePolicy.findOne = originalFindOne;
  }
});
