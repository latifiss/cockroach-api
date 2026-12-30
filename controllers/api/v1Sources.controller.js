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
    rights: (() => {
      const policy = policyById.get(source.id) || {};
      return {
        acquisition_method: policy.acquisition_method || source.source_rights.acquisition_method,
        permission_status: policy.permission_status || source.source_rights.permission_status,
        license_name: policy.license_name ?? source.source_rights.license_name,
        terms_url: policy.terms_url ?? source.source_rights.terms_url,
        attribution_required: policy.attribution_required ?? source.source_rights.attribution_required,
        headline_allowed: policy.headline_allowed === true,
        excerpt_allowed: policy.excerpt_allowed === true,
        full_text_allowed: policy.full_text_allowed === true,
        image_reuse_allowed: policy.image_reuse_allowed === true,
        redistribution_allowed: policy.redistribution_allowed === true,
        retention_days: policy.content_retention_days ?? source.source_rights.retention_days,
        reviewed_at: policy.reviewed_at ?? source.source_rights.reviewed_at,
        review_due_at: policy.review_due_at || null,
      };
    })(),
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
