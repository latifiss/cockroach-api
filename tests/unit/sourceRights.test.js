const test = require('node:test');
const assert = require('node:assert/strict');
const { createSourceRegistry } = require('../../services/collection/sourceRegistry');

test('unreviewed sources default to explicit non-redistribution rights', () => {
  const fetcher = async function fetchExample() {};
  fetcher.sourceCategory = 'News';
  const [source] = createSourceRegistry([fetcher]);

  assert.equal(source.source_rights.permission_status, 'unverified');
  assert.equal(source.source_rights.acquisition_method, 'unknown');
  assert.equal(source.source_rights.redistribution_allowed, false);
  assert.equal(source.source_rights.excerpt_allowed, false);
  assert.equal(source.source_rights.full_text_allowed, false);
  assert.equal(source.source_rights.image_reuse_allowed, false);
  assert.equal(source.source_rights.attribution_required, true);
});

test('source registry preserves explicitly reviewed permission metadata', () => {
  const fetcher = async function fetchLicensedExample() {};
  fetcher.sourceCategory = 'News';
  fetcher.acquisitionMethod = 'licensed_api';
  fetcher.permissionStatus = 'licensed';
  fetcher.licenseName = 'Publisher API Agreement';
  fetcher.termsUrl = 'https://publisher.example/terms';
  fetcher.redistributionAllowed = true;
  fetcher.excerptAllowed = true;
  fetcher.fullTextAllowed = false;
  fetcher.imageReuseAllowed = false;
  fetcher.contentRetentionDays = 30;
  fetcher.permissionReviewedAt = '2026-12-01T00:00:00.000Z';

  const [source] = createSourceRegistry([fetcher]);
  assert.deepEqual(source.source_rights, {
    acquisition_method: 'licensed_api',
    permission_status: 'licensed',
    license_name: 'Publisher API Agreement',
    terms_url: 'https://publisher.example/terms',
    attribution_required: true,
    redistribution_allowed: true,
    excerpt_allowed: true,
    full_text_allowed: false,
    image_reuse_allowed: false,
    retention_days: 30,
    reviewed_at: '2026-12-01T00:00:00.000Z',
  });
});

const {
  isHeadlineRedistributable,
  getRedistributableSourceIds,
  isArticleRedistributable,
  sanitizeArticleForRedistribution,
  buildRedistributableStoryClause,
} = require('../../services/api/sourceRights');

test('unverified, restricted and blocked publisher policies are not publicly redistributable', () => {
  for (const permission_status of ['unverified', 'restricted', 'blocked']) {
    assert.equal(isHeadlineRedistributable({
      permission_status,
      redistribution_allowed: true,
      headline_allowed: true,
    }), false);
  }
});

test('only explicitly permitted headlines enter public delivery source lists', () => {
  const rights = new Map([
    ['unreviewed', { permission_status: 'unverified', redistribution_allowed: false, headline_allowed: false }],
    ['licensed', { permission_status: 'licensed', redistribution_allowed: true, headline_allowed: true }],
    ['excerpt-only', { permission_status: 'permitted', redistribution_allowed: true, headline_allowed: false }],
  ]);
  assert.deepEqual(getRedistributableSourceIds(rights), ['licensed']);
  assert.equal(isArticleRedistributable({ collector_id: 'licensed' }, rights), true);
  assert.equal(isArticleRedistributable({ collector_id: 'unreviewed' }, rights), false);
});

test('article delivery removes excerpts and images without their separate permissions', () => {
  const article = {
    collector_id: 'publisher-a',
    title: 'Permitted headline',
    description: 'Unlicensed excerpt',
    meta_description: 'Unlicensed metadata',
    image_url: 'https://publisher.example/image.jpg',
    content: 'Full text',
  };
  const rights = new Map([['publisher-a', {
    permission_status: 'licensed',
    redistribution_allowed: true,
    headline_allowed: true,
    excerpt_allowed: false,
    image_reuse_allowed: false,
  }]]);
  const result = sanitizeArticleForRedistribution(article, rights);
  assert.equal(result.title, 'Permitted headline');
  assert.equal('description' in result, false);
  assert.equal('meta_description' in result, false);
  assert.equal('image_url' in result, false);
  assert.equal('content' in result, false);
  assert.equal(article.description, 'Unlicensed excerpt');
});

test('story delivery excludes clusters containing any source without headline rights', () => {
  const clause = buildRedistributableStoryClause(['licensed-a', 'licensed-b']);
  assert.deepEqual(clause, {
    $and: [
      { 'articles.collector_id': { $in: ['licensed-a', 'licensed-b'] } },
      { articles: { $not: { $elemMatch: { collector_id: { $nin: ['licensed-a', 'licensed-b'] } } } } },
    ],
  });
  assert.deepEqual(buildRedistributableStoryClause([]), { _id: { $exists: false } });
});
