const SourcePolicy = require('../../models/sourcePolicy.model');

const REDISTRIBUTABLE_STATUSES = new Set(['permitted', 'licensed']);

async function loadSourceRights() {
  const policies = await SourcePolicy.find().lean();
  return new Map(policies.map((policy) => [String(policy.source_id), policy]));
}

function isHeadlineRedistributable(policy) {
  return Boolean(policy
    && REDISTRIBUTABLE_STATUSES.has(policy.permission_status)
    && policy.redistribution_allowed === true
    && policy.headline_allowed === true);
}

function getRedistributableSourceIds(rights) {
  return [...rights.entries()]
    .filter(([, policy]) => isHeadlineRedistributable(policy))
    .map(([sourceId]) => sourceId);
}

function isArticleRedistributable(article, rights) {
  const sourceId = String(article?.collector_id || '');
  return Boolean(sourceId && isHeadlineRedistributable(rights.get(sourceId)));
}

function sanitizeArticleForRedistribution(article, rights) {
  const result = { ...article };
  const policy = rights.get(String(article?.collector_id || ''));
  if (!policy?.excerpt_allowed) {
    delete result.description;
    delete result.meta_description;
  }
  if (!policy?.image_reuse_allowed) delete result.image_url;
  delete result.content;
  delete result.contentEncoded;
  return result;
}

function buildRedistributableStoryClause(sourceIds) {
  if (!sourceIds.length) return { _id: { $exists: false } };
  return {
    $and: [
      { 'articles.collector_id': { $in: sourceIds } },
      { articles: { $not: { $elemMatch: { collector_id: { $nin: sourceIds } } } } },
    ],
  };
}

module.exports = {
  loadSourceRights,
  isHeadlineRedistributable,
  getRedistributableSourceIds,
  isArticleRedistributable,
  sanitizeArticleForRedistribution,
  buildRedistributableStoryClause,
};
