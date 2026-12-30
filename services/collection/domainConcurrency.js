function getSourceDomain(source) {
  try {
    return new URL(source.domain_url || source.baseUrl).hostname.toLowerCase();
  } catch {
    return String(source.id || 'unknown').toLowerCase();
  }
}

function acquireDomainSlot(activeDomains, source, limit) {
  const domain = getSourceDomain(source);
  const active = activeDomains.get(domain) || 0;
  if (active >= limit) return null;
  activeDomains.set(domain, active + 1);
  return domain;
}

function releaseDomainSlot(activeDomains, domain) {
  if (!domain) return;
  const active = activeDomains.get(domain) || 0;
  if (active <= 1) activeDomains.delete(domain);
  else activeDomains.set(domain, active - 1);
}

module.exports = { getSourceDomain, acquireDomainSlot, releaseDomainSlot };
