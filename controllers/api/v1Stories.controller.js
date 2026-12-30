const mongoose = require('mongoose');
const News = require('../../models/news.model');
const { loadSourceRights, getRedistributableSourceIds, buildRedistributableStoryClause, sanitizeArticleForRedistribution } = require('../../services/api/sourceRights');
const {
  parsePagination,
  escapeRegex,
  createRequestId,
  sendError,
  sendPage,
} = require('../../services/api/query');

function buildStoryFilter(query) {
  const filter = {};
  const clauses = [];
  if (query.source) {
    const sourceId = String(query.source).trim();
    clauses.push({ $or: [{ source_ids: sourceId }, { 'articles.source_id': sourceId }, { 'articles.publisher_id': sourceId }, { 'articles.collector_id': sourceId }] });
  }
  if (query.category) clauses.push({ 'articles.source_tags': String(query.category).trim() });
  if (query.q) {
    const search = String(query.q).trim();
    if (search.length < 2 || search.length > 200) {
      return { error: { code: 'INVALID_QUERY', message: 'q must contain between 2 and 200 characters.' } };
    }
    const expression = new RegExp(escapeRegex(search), 'i');
    clauses.push({ $or: [{ representative_title: expression }, { 'articles.title': expression }] });
  }
  if (clauses.length) filter.$and = clauses;
  return { filter };
}

async function listStories(req, res) {
  const pagination = parsePagination(req.query);
  const requestId = createRequestId(req);
  if (pagination.error) return sendError(res, 400, pagination.error.code, pagination.error.message, requestId);
  const built = buildStoryFilter(req.query);
  if (built.error) return sendError(res, 400, built.error.code, built.error.message, requestId);
  try {
    const rights = await loadSourceRights();
    const allowedSourceIds = getRedistributableSourceIds(rights);
    if (!allowedSourceIds.length) return sendPage(res, req, [], pagination, 0);
    const rightsClause = buildRedistributableStoryClause(allowedSourceIds);
    built.filter.$and = [...(built.filter.$and || []), ...(rightsClause.$and || [rightsClause])];
    const [stories, total] = await Promise.all([
      News.find(built.filter, {
        cluster_id: 1,
        representative_title: 1,
        size: 1,
        source_ids: 1,
        createdAt: 1,
        updatedAt: 1,
      }).sort({ updatedAt: -1, _id: -1 }).skip(pagination.skip).limit(pagination.limit).maxTimeMS(10000).lean(),
      News.countDocuments(built.filter).maxTimeMS(10000),
    ]);
    return sendPage(res, req, stories, pagination, total);
  } catch {
    return sendError(res, 500, 'STORY_QUERY_FAILED', 'Unable to retrieve stories at this time.', requestId);
  }
}

async function findStory(storyId, projection) {
  if (typeof storyId !== 'string' || !storyId.trim() || storyId.length > 200) return null;
  const rights = await loadSourceRights();
  const allowedSourceIds = getRedistributableSourceIds(rights);
  if (!allowedSourceIds.length) return null;
  const rightsClause = buildRedistributableStoryClause(allowedSourceIds);
  const filter = { cluster_id: storyId, ...rightsClause };
  const byClusterId = await News.findOne(filter, projection || null).maxTimeMS(10000).lean();
  if (byClusterId) return byClusterId;
  if (mongoose.Types.ObjectId.isValid(storyId)) {
    return News.findOne({ _id: storyId, ...rightsClause }, projection || null).maxTimeMS(10000).lean();
  }
  return null;
}

async function getStory(req, res) {
  try {
    const story = await findStory(req.params.storyId, {
      cluster_id: 1, representative_title: 1, size: 1, source_ids: 1, createdAt: 1, updatedAt: 1,
    });
    if (!story) return sendError(res, 404, 'STORY_NOT_FOUND', 'Story not found.', createRequestId(req));
    return res.json({ data: story, meta: { requestId: createRequestId(req), generatedAt: new Date().toISOString() } });
  } catch {
    return sendError(res, 500, 'STORY_QUERY_FAILED', 'Unable to retrieve the story at this time.', createRequestId(req));
  }
}

async function getStoryArticles(req, res) {
  const pagination = parsePagination(req.query);
  if (pagination.error) return sendError(res, 400, pagination.error.code, pagination.error.message, createRequestId(req));
  const story = await getStoryOrRespond(req, res, { 'articles.collector_id': 1, 'articles.article_id': 1, 'articles.title': 1, 'articles.description': 1, 'articles.published_at': 1, 'articles.source_id': 1, 'articles.publisher_id': 1, 'articles.collector_id': 1, 'articles.source_name': 1, 'articles.domain_url': 1, 'articles.source_link': 1, 'articles.canonical_url': 1, 'articles.link': 1, 'articles.image_url': 1, 'articles.categories': 1, 'articles.source_tags': 1 });
  if (!story) return;
  const rights = await loadSourceRights();
  const articles = [...(story.articles || [])].map((article) => sanitizeArticleForRedistribution(article, rights)).sort((a, b) => {
    const left = new Date(a.published_at || 0).getTime();
    const right = new Date(b.published_at || 0).getTime();
    return right - left;
  });
  return sendPage(res, req, articles.slice(pagination.skip, pagination.skip + pagination.limit), pagination, articles.length);
}

async function getStoryTimeline(req, res) {
  const pagination = parsePagination(req.query);
  if (pagination.error) return sendError(res, 400, pagination.error.code, pagination.error.message, createRequestId(req));
  const story = await getStoryOrRespond(req, res, { 'articles.article_id': 1, 'articles.title': 1, 'articles.published_at': 1, 'articles.source_id': 1, 'articles.source_name': 1, 'articles.canonical_url': 1, 'articles.link': 1, 'articles.source_link': 1 });
  if (!story) return;
  const timeline = [...(story.articles || [])]
    .filter((article) => article.published_at)
    .map((article) => ({
      publishedAt: article.published_at,
      title: article.title,
      sourceId: article.source_id,
      sourceName: article.source_name,
      articleId: article.article_id,
      url: article.canonical_url || article.link || article.source_link,
    }))
    .sort((a, b) => new Date(a.publishedAt) - new Date(b.publishedAt));
  return sendPage(res, req, timeline.slice(pagination.skip, pagination.skip + pagination.limit), pagination, timeline.length);
}

async function getStorySources(req, res) {
  const pagination = parsePagination(req.query);
  if (pagination.error) return sendError(res, 400, pagination.error.code, pagination.error.message, createRequestId(req));
  const story = await getStoryOrRespond(req, res, { 'articles.source_id': 1, 'articles.publisher_id': 1, 'articles.source_name': 1, 'articles.domain_url': 1, 'articles.source_link': 1 });
  if (!story) return;
  const sources = new Map();
  for (const article of story.articles || []) {
    const key = article.source_id || article.publisher_id || article.source_name;
    if (!key || sources.has(key)) continue;
    sources.set(key, {
      sourceId: article.source_id || article.publisher_id || null,
      name: article.source_name || null,
      domainUrl: article.domain_url || null,
      sourceUrl: article.source_link || null,
    });
  }
  const values = [...sources.values()];
  return sendPage(res, req, values.slice(pagination.skip, pagination.skip + pagination.limit), pagination, values.length);
}

async function getStoryOrRespond(req, res, projection) {
  try {
    const story = await findStory(req.params.storyId, projection);
    if (!story) sendError(res, 404, 'STORY_NOT_FOUND', 'Story not found.', createRequestId(req));
    return story;
  } catch {
    sendError(res, 500, 'STORY_QUERY_FAILED', 'Unable to retrieve the story at this time.', createRequestId(req));
    return null;
  }
}

module.exports = { listStories, getStory, getStoryArticles, getStoryTimeline, getStorySources, buildStoryFilter, findStory };
