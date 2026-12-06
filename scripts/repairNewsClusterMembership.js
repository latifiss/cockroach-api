require('dotenv').config();
const { connectDB, mongoose } = require('../db');
const News = require('../models/news.model');

function inspectClusterMembership(documents) {
  const occurrencesByArticleId = new Map();

  documents.forEach((document) => {
    (document.articles || []).forEach((article) => {
      if (!article?.article_id) return;
      const articleId = String(article.article_id);
      if (!occurrencesByArticleId.has(articleId)) occurrencesByArticleId.set(articleId, []);
      occurrencesByArticleId.get(articleId).push(String(document.cluster_id || document._id));
    });
  });

  const duplicateArticleIds = [];
  let duplicateOccurrences = 0;

  for (const [articleId, clusters] of occurrencesByArticleId) {
    if (clusters.length < 2) continue;
    duplicateArticleIds.push({
      article_id: articleId,
      occurrences: clusters.length,
      clusters: [...new Set(clusters)],
    });
    duplicateOccurrences += clusters.length - 1;
  }

  return {
    duplicateArticleIds,
    duplicateArticleIdCount: duplicateArticleIds.length,
    duplicateOccurrences,
    emptyClusterCount: documents.filter(
      (document) => !Array.isArray(document.articles) || document.articles.length === 0
    ).length,
  };
}

async function main() {
  if (process.argv.includes('--apply')) {
    process.stderr.write('⛔ --apply is disabled. Cluster membership is immutable; this command is diagnostics-only. No database connection was opened and no records were changed.\n');
    process.exitCode = 1;
    return;
  }

  try {
    await connectDB({ maxPoolSize: 3 });
    process.stdout.write('🔎 Inspecting news cluster membership (read-only)...\n');
    const documents = await News.find(
      {},
      { _id: 1, cluster_id: 1, articles: 1 }
    ).lean();

    const diagnostics = inspectClusterMembership(documents);
    process.stdout.write('\n🔍 CLUSTER MEMBERSHIP DIAGNOSTICS\n');
    process.stdout.write(JSON.stringify({
      mode: 'read-only',
      clustersScanned: documents.length,
      duplicateArticleIds: diagnostics.duplicateArticleIdCount,
      duplicateOccurrences: diagnostics.duplicateOccurrences,
      emptyClusters: diagnostics.emptyClusterCount,
      duplicateExamples: diagnostics.duplicateArticleIds.slice(0, 20),
    }, null, 2));
    process.stdout.write('\n\nℹ️ No changes were made. Existing article-to-cluster assignments are never repaired, moved, or removed by this script.\n');
  } catch (error) {
    process.stderr.write(`❌ Cluster membership diagnostics failed: ${error.stack || error.message}\n`);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) main();

module.exports = { inspectClusterMembership };
