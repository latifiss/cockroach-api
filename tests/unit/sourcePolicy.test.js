const test = require('node:test');
const assert = require('node:assert/strict');
const SourcePolicy = require('../../models/sourcePolicy.model');
const { sourceRegistry } = require('../../services/collection');
const { updateSourcePolicy } = require('../../controllers/operations.controller');

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test('source policy schema defaults to unverified with content permissions disabled', () => {
  const policy = new SourcePolicy({ source_id: 'publisher-1', source_name: 'Publisher One' });
  assert.equal(policy.permission_status, 'unverified');
  assert.equal(policy.acquisition_method, 'unknown');
  assert.equal(policy.attribution_required, true);
  assert.equal(policy.headline_allowed, false);
  assert.equal(policy.excerpt_allowed, false);
  assert.equal(policy.full_text_allowed, false);
  assert.equal(policy.image_reuse_allowed, false);
  assert.equal(policy.redistribution_allowed, false);
});

test('source policy update stores explicit reviewed permissions for a configured source', async () => {
  const original = SourcePolicy.findOneAndUpdate;
  let update;
  SourcePolicy.findOneAndUpdate = (filter, value) => ({
    lean: async () => {
      update = { filter, value };
      return { source_id: filter.source_id, ...value.$set };
    },
  });
  try {
    const source = sourceRegistry[0];
    const res = response();
    await updateSourcePolicy({
      params: { sourceId: source.id },
      body: {
        acquisition_method: 'rss_feed',
        permission_status: 'licensed',
        license_name: 'Publisher syndication agreement',
        terms_url: 'https://publisher.example/terms',
        headline_allowed: true,
        excerpt_allowed: true,
        redistribution_allowed: true,
        attribution_required: true,
        reviewed_by: 'Operations',
        content_retention_days: 30,
      },
    }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(update.filter.source_id, source.id);
    assert.equal(update.value.$set.permission_status, 'licensed');
    assert.equal(update.value.$set.redistribution_allowed, true);
    assert.equal(update.value.$set.content_retention_days, 30);
    assert.ok(update.value.$set.reviewed_at instanceof Date);
  } finally {
    SourcePolicy.findOneAndUpdate = original;
  }
});

test('source policy update rejects content permissions for unverified or blocked sources', async () => {
  const res = response();
  await updateSourcePolicy({
    params: { sourceId: sourceRegistry[0].id },
    body: {
      acquisition_method: 'rss_feed',
      permission_status: 'unverified',
      headline_allowed: true,
    },
  }, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /cannot be enabled/);
});

test('source policy update rejects unknown sources and unsafe terms URLs', async () => {
  const missing = response();
  await updateSourcePolicy({ params: { sourceId: 'not-configured' }, body: {} }, missing);
  assert.equal(missing.statusCode, 404);

  const unsafe = response();
  await updateSourcePolicy({
    params: { sourceId: sourceRegistry[0].id },
    body: { permission_status: 'permitted', terms_url: 'javascript:alert(1)' },
  }, unsafe);
  assert.equal(unsafe.statusCode, 400);
});


test('source policy update requires review evidence before granting redistribution rights', async () => {
  const res = response();
  await updateSourcePolicy({
    params: { sourceId: sourceRegistry[0].id },
    body: {
      permission_status: 'permitted',
      headline_allowed: true,
      redistribution_allowed: true,
    },
  }, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /reviewer and a terms URL or documented review notes/);
});

test('licensed source policies require an explicit license name', async () => {
  const res = response();
  await updateSourcePolicy({
    params: { sourceId: sourceRegistry[0].id },
    body: {
      permission_status: 'licensed',
      reviewed_by: 'Operations',
      terms_url: 'https://publisher.example/terms',
    },
  }, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /license_name is required/);
});
