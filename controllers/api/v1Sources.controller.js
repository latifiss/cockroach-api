const { sourceRegistry } = require('../../services/collection');
const { getRightsCoverage } = require('../../services/api/sourceRightsPolicy');

function listSources(req, res) {
  const sources = sourceRegistry.map((source) => ({
    sourceId: source.id,
    publisherId: source.publisher_id,
    name: source.name,
    domainUrl: source.domain_url,
    category: source.source_category,
    tags: [...source.source_tags],
    origin: source.source_origin || null,
    rights: { ...source.source_rights },
  }));
  return res.json({
    data: sources,
    meta: { generatedAt: new Date().toISOString(), total: sources.length, rightsCoverage: getRightsCoverage() },
  });
}

module.exports = { listSources };
