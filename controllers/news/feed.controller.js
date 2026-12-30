const crypto = require('crypto');
const News = require('../../models/news.model');
const { getRepresentativeTitle } = require('../../utils/representativeTitle');
const { createLogger } = require('../../utils/logger');

const logger = createLogger();
const FEED_QUERY_MAX_TIME_MS = Math.max(1000, Number.parseInt(process.env.FEED_QUERY_MAX_TIME_MS, 10) || 30000);

function cleanText(text) {
  return text ? String(text).replace(/\n/g, '').replace(/\s+/g, ' ').trim() : '';
}

function generateClusterId(cluster) {
  const ids = cluster.map((article) => article.article_id || article.link || article.title).sort().join('|');
  return crypto.createHash('sha256').update(ids).digest('hex').slice(0, 32);
}

function parsePositiveInteger(value, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, maximum) : fallback;
}

async function getNewsFeed(req, res) {
  try {
    const page = parsePositiveInteger(req.query.page, 1);
    const limit = parsePositiveInteger(req.query.limit, 200, 200);
    const skip = (page - 1) * limit;

    let clusterQuery = News.find({}, {
      cluster_id: 1,
      articles: 1,
      representative_title: 1,
      average_relevance: 1,
    });
    if (typeof clusterQuery.sort === 'function') {
      clusterQuery = clusterQuery.sort({ average_relevance: -1, updatedAt: -1 });
    }
    if (typeof clusterQuery.skip === 'function') clusterQuery = clusterQuery.skip(skip);
    if (typeof clusterQuery.limit === 'function') clusterQuery = clusterQuery.limit(limit);
    if (typeof clusterQuery.maxTimeMS === 'function') {
      clusterQuery = clusterQuery.maxTimeMS(FEED_QUERY_MAX_TIME_MS);
    }
    if (typeof clusterQuery.lean === 'function') clusterQuery = clusterQuery.lean();

    let summaryQuery = News.aggregate([
      {
        $group: {
          _id: null,
          total_clusters: { $sum: 1 },
          total_articles: {
            $sum: { $size: { $ifNull: ['$articles', []] } },
          },
          last_updated: { $max: '$updatedAt' },
        },
      },
    ]);
    if (typeof summaryQuery.option === 'function') {
      summaryQuery = summaryQuery.option({ maxTimeMS: FEED_QUERY_MAX_TIME_MS });
    }

    const [storedClusters, summaries] = await Promise.all([clusterQuery, summaryQuery]);
    const summary = summaries[0] || {};
    const snapshotAt = new Date();
    const lastUpdated = summary.last_updated
      ? new Date(summary.last_updated)
      : snapshotAt;

    const clusters = storedClusters.map((storedCluster) => {
      const articles = storedCluster.articles || [];
      return {
        cluster_id: storedCluster.cluster_id || generateClusterId(articles),
        size: articles.length,
        representative_title: cleanText(getRepresentativeTitle(articles)) || 'No title',
        average_relevance: articles.length
          ? articles.reduce((sum, article) => sum + (article.relevance_score || 0), 0) / articles.length
          : Number(storedCluster.average_relevance) || 0,
        articles: articles.map((article) => ({ ...article, title: cleanText(article.title) })),
      };
    });

    return res.json({
      clustered_count: summary.total_clusters || 0,
      page,
      per_page: limit,
      total_articles: summary.total_articles || 0,
      total_clusters: summary.total_clusters || 0,
      last_updated: lastUpdated.toISOString(),
      next_update: new Date(snapshotAt.getTime() + 15 * 60 * 1000).toISOString(),
      clusters,
    });
  } catch (error) {
    logger.error('News feed response failed', { error });
    return res.status(500).json({ error: 'Server error' });
  }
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

module.exports = { getNewsFeed, mergeClusters };
