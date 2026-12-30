const test = require('node:test');
const assert = require('node:assert/strict');
const { parsePagination, parseDateRange, escapeRegex } = require('../../services/api/query');
const { buildArticleFilter } = require('../../controllers/api/v1News.controller');
const { buildStoryFilter } = require('../../controllers/api/v1Stories.controller');

test('pagination applies defaults and maximum page size', () => {
  assert.deepEqual(parsePagination({}), { page: 1, limit: 20, skip: 0 });
  assert.deepEqual(parsePagination({ page: '2', limit: '500' }), { page: 2, limit: 100, skip: 100 });
});

test('pagination rejects invalid and unsafe values', () => {
  assert.equal(parsePagination({ page: '0' }).error.code, 'INVALID_PAGINATION');
  assert.equal(parsePagination({ limit: 'many' }).error.code, 'INVALID_PAGINATION');
  assert.equal(parsePagination({ page: '9007199254740991', limit: '100' }).error.code, 'INVALID_PAGINATION');
});

test('date range validates ISO dates and ordering', () => {
  assert.equal(parseDateRange({ from: 'not-a-date' }).error.code, 'INVALID_DATE');
  assert.equal(parseDateRange({ from: '2026-02-31' }).error.code, 'INVALID_DATE');
  assert.equal(parseDateRange({ from: '2026-02-01T10:00:00' }).error.code, 'INVALID_DATE');
  assert.equal(parseDateRange({ from: '2026-02-02', to: '2026-02-01' }).error.code, 'INVALID_DATE_RANGE');
  assert.equal(parseDateRange({ from: '2026-02-01T00:00:00Z' }).from.toISOString(), '2026-02-01T00:00:00.000Z');
});

test('search terms are escaped before regular expression use', () => {
  assert.equal(escapeRegex('oil (prices)+'), 'oil \\(prices\\)\\+');
  const result = buildArticleFilter({ q: 'oil.*' });
  assert.equal(result.filter.$and[0].$or[0].title.source, 'oil\\.\\*');
});

test('article filters preserve category, source and search constraints together', () => {
  const result = buildArticleFilter({ q: 'oil', category: 'business', source: 'publisher-1' });
  assert.equal(result.filter.$and.length, 3);
  assert.equal(result.filter.$and[0].$or[0].source_id, 'publisher-1');
  assert.equal(result.filter.$and[1].$or[0].categories, 'business');
  assert.equal(result.filter.$and[2].$or[0].title.source, 'oil');
});

test('story search validates query length and escapes user input', () => {
  assert.equal(buildStoryFilter({ q: 'x' }).error.code, 'INVALID_QUERY');
  assert.equal(buildStoryFilter({ q: 'oil.*' }).filter.$and[0].$or[0].representative_title.source, 'oil\\.\\*');
});

test('story filters support source, category and literal title search together', () => {
  const result = buildStoryFilter({ q: 'oil', category: 'business', source: 'publisher-1' });
  assert.equal(result.filter.$and.length, 3);
  assert.equal(result.filter.$and[0].$or[0].source_ids, 'publisher-1');
  assert.equal(result.filter.$and[1]['articles.source_tags'], 'business');
});
