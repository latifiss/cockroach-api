const crypto = require('crypto');
const News = require('../../models/news.model');
const { getRepresentativeTitle } = require('../../utils/representativeTitle');
const { createLogger } = require('../../utils/logger');

const logger = createLogger();
const CACHE_TTL_MS = 15 * 60 * 1000;
const CACHE_REFRESH_MAX_TIME_MS = Math.max(1000, Number.parseInt(process.env.CACHE_REFRESH_MAX_TIME_MS, 10) || 4 * 60 * 1000);
const CACHE_REFRESH_BATCH_SIZE = Math.max(10, Number.parseInt(process.env.CACHE_REFRESH_BATCH_SIZE, 10) || 100);
let cacheRefreshPromise = null;
let cachedNews = {
  clusters: [],
  lastUpdated: new Date(0),
  expiration: CACHE_TTL_MS,
};

function cleanText(text) {
  return text ? String(text).replace(/\n/g, '').replace(/\s+/g, ' ').trim() : '';
}

function generateClusterId(cluster) {
  const ids = cluster.map((article) => article.article_id || article.link || article.title).sort().join('|');
  return crypto.createHash('sha256').update(ids).digest('hex').slice(0, 32);
}

async function updateNewsCache() {
  if (cacheRefreshPromise) return cacheRefreshPromise;

  cacheRefreshPromise = (async () => {
    const startedAt = Date.now();
    let cursor;
    try {
      cursor = News.find({}, { articles: 1, _id: 0 })
        .sort({ average_relevance: -1, updatedAt: -1 })
        .maxTimeMS(CACHE_REFRESH_MAX_TIME_MS)
        .allowDiskUse(true)
        .lean()
        .cursor({ batchSize: CACHE_REFRESH_BATCH_SIZE });

      const clusters = [];
      let articleCount = 0;

      for await (const storedCluster of cursor) {
        const articles = storedCluster.articles || [];
        clusters.push(articles);
        articleCount += articles.length;
      }

      const refreshedCache = {
        clusters,
        lastUpdated: new Date(),
        expiration: CACHE_TTL_MS,
      };

      cachedNews = refreshedCache;
      logger.info('Persisted news feed cache refreshed', {
        clusters: clusters.length,
        articles: articleCount,
        durationMs: Date.now() - startedAt,
        batchSize: CACHE_REFRESH_BATCH_SIZE,
        projectedFields: ['articles'],
      });
      return cachedNews;
    } catch (error) {
      logger.error('Persisted news feed cache refresh failed; retaining previous cache', {
        maxTimeMs: CACHE_REFRESH_MAX_TIME_MS,
        batchSize: CACHE_REFRESH_BATCH_SIZE,
        durationMs: Date.now() - startedAt,
        error,
      });
      throw error;
    } finally {
      if (cursor) await cursor.close().catch(() => {});
      cacheRefreshPromise = null;
    }
  })();

  return cacheRefreshPromise;
}

function mergeClusters(newClusters, oldClusters) {
  const seenArticles = new Set();
  return [...newClusters, ...oldClusters].map((cluster) => cluster.filter((article) => {
    const key = article.article_id || article.link || article.title;
    if (seenArticles.has(key)) return false;
    seenArticles.add(key);
    return true;
  })).filter((cluster) => cluster.length);
}

const getNewsFeed = async (req, res) => {
  try {
    if (Date.now() - cachedNews.lastUpdated.getTime() >= CACHE_TTL_MS) {
      await updateNewsCache();
    }
    const pageNum = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limitNum = Math.min(200, Math.max(1, Number.parseInt(req.query.limit, 10) || 200));
    const clusters = cachedNews.clusters;
    const totalArticles = clusters.reduce((sum, cluster) => sum + cluster.length, 0);
    return res.json({
      clustered_count: clusters.length,
      page: pageNum,
      per_page: limitNum,
      total_articles: totalArticles,
      total_clusters: clusters.length,
      last_updated: cachedNews.lastUpdated.toISOString(),
      next_update: new Date(cachedNews.lastUpdated.getTime() + cachedNews.expiration).toISOString(),
      clusters: clusters.slice((pageNum - 1) * limitNum, pageNum * limitNum).map((cluster) => ({
        cluster_id: generateClusterId(cluster),
        size: cluster.length,
        representative_title: cleanText(getRepresentativeTitle(cluster)) || 'No title',
        average_relevance: cluster.length
          ? cluster.reduce((sum, article) => sum + (article.relevance_score || 0), 0) / cluster.length
          : 0,
        articles: cluster.map((article) => ({ ...article, title: cleanText(article.title) })),
      })),
    });
  } catch (error) {
    logger.error('News feed response failed', { error });
    return res.status(500).json({ error: 'Server error' });
  }
};

module.exports = { getNewsFeed, updateNewsCache, mergeClusters };
