const { sourceRegistry } = require('../../services/collection');
const SourcePolicy = require('../../models/sourcePolicy.model');

async function listSources(req, res) {
  try {
    const policies = await SourcePolicy.find().lean();
    const policyById = new Map(policies.map((policy) => [policy.source_id, policy]));
    const sources = sourceRegistry.map((source) => ({
    sourceId: source.id,
    publisherId: source.publisher_id,
    name: source.name,
    domainUrl: source.domain_url,
    category: source.source_category,
    tags: [...source.source_tags],
    origin: source.source_origin || null,
    rights: { ...source.source_rights, ...(policyById.get(source.id) || {}) },
  }));
    return res.json({
      data: sources,
      meta: { generatedAt: new Date().toISOString(), total: sources.length },
    });
  } catch {
    return res.status(503).json({ error: { code: 'SOURCE_POLICY_UNAVAILABLE', message: 'Source permission metadata is temporarily unavailable.' } });
  }
}

module.exports = { listSources };
