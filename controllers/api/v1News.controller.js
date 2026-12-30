const Latest = require('../../models/latest.model');
const News = require('../../models/news.model');
const { loadSourceRights, getRedistributableSourceIds, sanitizeArticleForRedistribution } = require('../../services/api/sourceRights');
const {
  parsePagination,
  parseDateRange,
  escapeRegex,
  createRequestId,
  sendError,
  sendPage,
} = require('../../services/api/query');

function buildArticleFilter(query, extra = {}) {
  const filter = { ...extra };
  const clauses = [];
  if (filter.$or) {
    clauses.push({ $or: filter.$or });
    delete filter.$or;
  }
  const dateRange = parseDateRange(query);
  if (dateRange.error) return dateRange;
  if (dateRange.from || dateRange.to) {
    filter.published_at = {};
    if (dateRange.from) filter.published_at.$gte = dateRange.from;
    if (dateRange.to) filter.published_at.$lte = dateRange.to;
  }
  if (query.source) {
    const sourceId = String(query.source).trim();
    clauses.push({ $or: [{ source_id: sourceId }, { publisher_id: sourceId }, { collector_id: sourceId }] });
  }
  if (query.category) {
    const category = String(query.category).trim();
    clauses.push({ $or: [
      { categories: category },
      { source_tags: category },
      { source_category: category },
    ] });
  }
  if (query.q) {
    const search = String(query.q).trim();
    if (search.length < 2 || search.length > 200) {
      return { error: { code: 'INVALID_QUERY', message: 'q must contain between 2 and 200 characters.' } };
    }
    const expression = new RegExp(escapeRegex(search), 'i');
    clauses.push({ $or: [
      { title: expression },
      { description: expression },
      { meta_description: expression },
      { source_name: expression },
    ] });
  }
  if (clauses.length) filter.$and = [...(filter.$and || []), ...clauses];
  return { filter };
}

async function listArticles(req, res, extra = {}) {
  const pagination = parsePagination(req.query);
  const requestId = createRequestId(req);
  if (pagination.error) return sendError(res, 400, pagination.error.code, pagination.error.message, requestId);
  const built = buildArticleFilter(req.query, extra);
  if (built.error) return sendError(res, 400, built.error.code, built.error.message, requestId);
  try {
    const rights = await loadSourceRights();
    const allowedSourceIds = getRedistributableSourceIds(rights);
    if (!allowedSourceIds.length) return sendPage(res, req, [], pagination, 0);
    built.filter.$and = [...(built.filter.$and || []), { collector_id: { $in: allowedSourceIds } }];
    const [articles, total] = await Promise.all([
      Latest.find(built.filter).select('-content').sort({ published_at: -1, first_seen_at: -1, _id: -1 })
        .skip(pagination.skip).limit(pagination.limit).maxTimeMS(10000).lean(),
      Latest.countDocuments(built.filter).maxTimeMS(10000),
    ]);
    return sendPage(res, req, articles.map((article) => sanitizeArticleForRedistribution(article, rights)), pagination, total);
  } catch {
    return sendError(res, 500, 'NEWS_QUERY_FAILED', 'Unable to retrieve news at this time.', requestId);
  }
}

async function getLatestNews(req, res) {
  return listArticles(req, res);
}

async function searchNews(req, res) {
  if (!req.query.q) {
    return sendError(res, 400, 'MISSING_QUERY', 'q is required.', createRequestId(req));
  }
  return listArticles(req, res);
}

async function getCategoryNews(req, res) {
  return listArticles(req, res, { $or: [
    { categories: req.params.category },
    { source_tags: req.params.category },
    { source_category: req.params.category },
  ] });
}

async function getSourceNews(req, res) {
  return listArticles(req, res, { $or: [
    { source_id: req.params.sourceId },
    { publisher_id: req.params.sourceId },
    { collector_id: req.params.sourceId },
  ] });
}

async function getArticle(req, res) {
  const articleId = String(req.params.articleId || '').trim();
  if (!articleId || articleId.length > 200) {
    return sendError(res, 400, 'INVALID_ARTICLE_ID', 'A valid article ID is required.', createRequestId(req));
  }
  try {
    const rights = await loadSourceRights();
    const allowedSourceIds = getRedistributableSourceIds(rights);
    if (!allowedSourceIds.length) return sendError(res, 404, 'ARTICLE_NOT_FOUND', 'Article not found.', createRequestId(req));
    const article = await Latest.findOne({ article_id: articleId, collector_id: { $in: allowedSourceIds } }).select('-content').maxTimeMS(10000).lean();
    if (!article) return sendError(res, 404, 'ARTICLE_NOT_FOUND', 'Article not found.', createRequestId(req));
    return res.json({ data: sanitizeArticleForRedistribution(article, rights), meta: { requestId: createRequestId(req), generatedAt: new Date().toISOString() } });
  } catch {
    return sendError(res, 500, 'NEWS_QUERY_FAILED', 'Unable to retrieve the article at this time.', createRequestId(req));
  }
}


async function getRelatedArticles(req, res) {
  const articleId = String(req.params.articleId || '').trim();
  const requestId = createRequestId(req);
  const pagination = parsePagination(req.query);
  if (pagination.error) return sendError(res, 400, pagination.error.code, pagination.error.message, requestId);
  if (!articleId || articleId.length > 200) {
    return sendError(res, 400, 'INVALID_ARTICLE_ID', 'A valid article ID is required.', requestId);
  }
  try {
    const rights = await loadSourceRights();
    const allowedSourceIds = getRedistributableSourceIds(rights);
    if (!allowedSourceIds.length) return sendError(res, 404, 'ARTICLE_NOT_FOUND', 'Article not found.', requestId);
    const articleExists = await Latest.exists({ article_id: articleId, collector_id: { $in: allowedSourceIds } }).maxTimeMS(10000);
    if (!articleExists) return sendError(res, 404, 'ARTICLE_NOT_FOUND', 'Article not found.', requestId);
    const story = await News.findOne({ 'articles.article_id': articleId }, {
      cluster_id: 1,
      'articles.article_id': 1,
      'articles.title': 1,
      'articles.description': 1,
      'articles.published_at': 1,
      'articles.source_id': 1,
      'articles.collector_id': 1,
      'articles.source_name': 1,
      'articles.domain_url': 1,
      'articles.canonical_url': 1,
      'articles.link': 1,
      'articles.image_url': 1,
    }).maxTimeMS(10000).lean();
    const related = (story?.articles || [])
      .filter((article) => article.article_id !== articleId && allowedSourceIds.includes(String(article.collector_id || '')))
      .map((article) => sanitizeArticleForRedistribution(article, rights));
    const data = related.slice(pagination.skip, pagination.skip + pagination.limit);
    return res.json({
      data,
      meta: {
        requestId,
        generatedAt: new Date().toISOString(),
        page: pagination.page,
        limit: pagination.limit,
        total: related.length,
        hasMore: pagination.skip + data.length < related.length,
        storyId: story?.cluster_id || null,
      },
    });
  } catch {
    return sendError(res, 500, 'NEWS_QUERY_FAILED', 'Unable to retrieve related reporting at this time.', requestId);
  }
}

module.exports = { listArticles, getLatestNews, searchNews, getCategoryNews, getSourceNews, getArticle, getRelatedArticles, buildArticleFilter };
