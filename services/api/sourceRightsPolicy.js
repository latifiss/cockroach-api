const { sourceRegistry } = require('../collection');

const rightsBySourceId = new Map();
for (const source of sourceRegistry) {
  const rights = source.source_rights;
  rightsBySourceId.set(source.id, rights);
  if (source.publisher_id) rightsBySourceId.set(source.publisher_id, rights);
}

function getArticleRights(article) {
  const candidates = [article?.collector_id, article?.source_id, article?.publisher_id];
  for (const candidate of candidates) {
    if (candidate && rightsBySourceId.has(String(candidate))) return rightsBySourceId.get(String(candidate));
  }
  return {
    permission_status: 'unverified',
    attribution_required: true,
    excerpt_allowed: false,
    full_text_allowed: false,
    image_reuse_allowed: false,
    redistribution_allowed: false,
  };
}

function getRightsCoverage() {
  const summary = { total: sourceRegistry.length, licensed: 0, permitted: 0, restricted: 0, unverified: 0 };
  for (const source of sourceRegistry) {
    const status = source.source_rights.permission_status;
    if (status === 'licensed') summary.licensed += 1;
    else if (status === 'permitted') summary.permitted += 1;
    else if (status === 'restricted' || status === 'prohibited') summary.restricted += 1;
    else summary.unverified += 1;
  }
  summary.reviewed = summary.total - summary.unverified;
  summary.review_required = summary.unverified;
  return summary;
}

function isPermissionApproved(rights) {
  return ['licensed', 'permitted'].includes(rights.permission_status) && rights.redistribution_allowed === true;
}

function sanitizeArticleWithRights(article, rights) {
  if (!article || typeof article !== 'object') return article;
  const safe = { ...article };
  if (!isPermissionApproved(rights) || (!rights.excerpt_allowed && !rights.full_text_allowed)) {
    delete safe.description;
    delete safe.meta_description;
    delete safe.content;
  }
  if (!isPermissionApproved(rights) || !rights.image_reuse_allowed) {
    delete safe.image_url;
    safe.has_image = false;
  }
  return safe;
}

function applySourceRights(article) {
  return sanitizeArticleWithRights(article, getArticleRights(article));
}

function applySourceRightsToList(articles) {
  return Array.isArray(articles) ? articles.map(applySourceRights) : [];
}

module.exports = { getArticleRights, getRightsCoverage, isPermissionApproved, sanitizeArticleWithRights, applySourceRights, applySourceRightsToList };
