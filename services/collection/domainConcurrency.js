function getSourceDomain(source) {
  const value = String(source.domain_url || source.baseUrl || '').trim();
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : 'https://' + value);
    return url.hostname.toLowerCase().replace(/^www\./, '');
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
