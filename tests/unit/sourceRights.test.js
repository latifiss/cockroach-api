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
