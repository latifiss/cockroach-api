const test = require('node:test');
const assert = require('node:assert/strict');
const { sourceRegistry } = require('../../services/collection');
const {
  getArticleRights,
  getRightsCoverage,
  sanitizeArticleWithRights,
  applySourceRights,
  applySourceRightsToList,
} = require('../../services/api/sourceRightsPolicy');

test('rights coverage makes unresolved publisher reviews visible', () => {
  const coverage = getRightsCoverage();
  assert.equal(coverage.total, sourceRegistry.length);
  assert.equal(coverage.reviewed + coverage.review_required, coverage.total);
  assert.equal(coverage.unverified, coverage.review_required);
});

test('only explicitly reviewed redistribution permissions expose excerpts and image URLs', () => {
  const article = {
    title: 'Licensed headline',
    description: 'Approved excerpt',
    image_url: 'https://publisher.example/approved.jpg',
    has_image: true,
  };
  const approved = sanitizeArticleWithRights(article, {
    permission_status: 'licensed',
    redistribution_allowed: true,
    excerpt_allowed: true,
    full_text_allowed: false,
    image_reuse_allowed: true,
  });
  assert.equal(approved.description, 'Approved excerpt');
  assert.equal(approved.image_url, 'https://publisher.example/approved.jpg');
  const denied = sanitizeArticleWithRights(article, {
    permission_status: 'unverified',
    redistribution_allowed: true,
    excerpt_allowed: true,
    image_reuse_allowed: true,
  });
  assert.equal('description' in denied, false);
  assert.equal('image_url' in denied, false);
});

test('unknown publishers are treated as unverified and cannot redistribute descriptions or images', () => {
  const rights = getArticleRights({ source_id: 'not-configured' });
  assert.equal(rights.permission_status, 'unverified');
  assert.equal(rights.redistribution_allowed, false);
  const article = applySourceRights({
    article_id: 'unknown-article',
    source_id: 'not-configured',
    title: 'A factual headline',
    description: 'Publisher description',
    meta_description: 'Publisher metadata',
    content: 'Full publisher content',
    image_url: 'https://publisher.example/image.jpg',
    has_image: true,
    link: 'https://publisher.example/story',
  });
  assert.equal(article.title, 'A factual headline');
  assert.equal(article.link, 'https://publisher.example/story');
  assert.equal('description' in article, false);
  assert.equal('meta_description' in article, false);
  assert.equal('content' in article, false);
  assert.equal('image_url' in article, false);
  assert.equal(article.has_image, false);
});

test('unreviewed configured publishers do not expose excerpt or image content through the API policy', () => {
  const source = sourceRegistry.find((item) => item.source_rights.permission_status === 'unverified');
  assert.ok(source);
  const safe = applySourceRights({
    article_id: 'configured-article',
    source_id: source.publisher_id || source.id,
    collector_id: source.id,
    title: 'Headline',
    description: 'Unlicensed excerpt',
    image_url: 'https://publisher.example/image.jpg',
    has_image: true,
  });
  assert.equal(safe.title, 'Headline');
  assert.equal('description' in safe, false);
  assert.equal('image_url' in safe, false);
  assert.equal(safe.has_image, false);
});

test('rights policy sanitizes each article in a story response without mutating originals', () => {
  const original = {
    article_id: 'story-article',
    source_id: 'unknown-source',
    title: 'Story headline',
    description: 'Unverified text',
  };
  const [safe] = applySourceRightsToList([original]);
  assert.equal('description' in safe, false);
  assert.equal(original.description, 'Unverified text');
});
