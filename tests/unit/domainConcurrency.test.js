const test = require('node:test');
const assert = require('node:assert/strict');
const {
  getSourceDomain,
  acquireDomainSlot,
  releaseDomainSlot,
} = require('../../services/collection/domainConcurrency');

test('publisher hostnames normalize scheme and www aliases', () => {
  assert.equal(getSourceDomain({ id: 'a', domain_url: 'https://www.example.com/news' }), 'example.com');
  assert.equal(getSourceDomain({ id: 'b', domain_url: 'example.com' }), 'example.com');
});

test('publisher domain slots enforce and release the configured limit', () => {
  const active = new Map();
  const first = { id: 'publisher-a', domain_url: 'https://example.com' };
  const second = { id: 'publisher-b', domain_url: 'https://www.example.com/feed' };
  const other = { id: 'publisher-c', domain_url: 'https://other.example' };

  const firstSlot = acquireDomainSlot(active, first, 1);
  assert.equal(firstSlot, 'example.com');
  assert.equal(acquireDomainSlot(active, second, 1), null);
  const otherSlot = acquireDomainSlot(active, other, 1);
  assert.equal(otherSlot, 'other.example');

  releaseDomainSlot(active, firstSlot);
  assert.equal(acquireDomainSlot(active, second, 1), 'example.com');
  releaseDomainSlot(active, 'example.com');
  releaseDomainSlot(active, otherSlot);
  assert.equal(active.size, 0);
});
