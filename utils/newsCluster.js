let extractorPromise;

function cosineSimilarity(vecA, vecB) {
  if (!vecA || !vecB || vecA.length !== vecB.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < vecA.length; index += 1) {
    dot += vecA[index] * vecB[index];
    normA += vecA[index] * vecA[index];
    normB += vecB[index] * vecB[index];
  }
  const denominator = Math.sqrt(normA) * Math.sqrt(normB);
  return denominator > 0 ? dot / denominator : 0;
}

function articleSortKey(article) {
  const identity = String(article.article_id || '');
  const source = String(article.source_id || article.source_name || '');
      const text = preprocessText(String(article.title || '') + ' ' + String(article.description || ''));
  return `${identity}\u0000${source}\u0000${text}`;
}

function clusterArticles(articles, embeddings, threshold = 0.5) {
  if (!Array.isArray(articles) || !Array.isArray(embeddings) || articles.length !== embeddings.length) {
    throw new TypeError('Articles and embeddings must be arrays with matching lengths');
  }

  const ordered = articles
    .map((article, index) => ({ article, embedding: embeddings[index], sortKey: articleSortKey(article) }))
    .sort((left, right) => left.sortKey < right.sortKey ? -1 : left.sortKey > right.sortKey ? 1 : 0);

  const orderedArticles = ordered.map((item) => item.article);
  const orderedEmbeddings = ordered.map((item) => item.embedding);
  const clusters = [];
  const used = new Set();

  for (let index = 0; index < orderedArticles.length; index += 1) {
    if (used.has(index)) continue;
    const cluster = [orderedArticles[index]];
    const sources = new Set([orderedArticles[index].source_id || orderedArticles[index].source_name]);
    used.add(index);

    for (let candidate = 0; candidate < orderedArticles.length; candidate += 1) {
      if (candidate === index || used.has(candidate)) continue;
      const source = orderedArticles[candidate].source_id || orderedArticles[candidate].source_name;
      if (sources.has(source)) continue;
      if (cosineSimilarity(orderedEmbeddings[index], orderedEmbeddings[candidate]) >= threshold) {
        cluster.push(orderedArticles[candidate]);
        sources.add(source);
        used.add(candidate);
      }
    }
    clusters.push(cluster);
  }

  return clusters.sort((left, right) => right.length - left.length);
}

async function getExtractor() {
  if (!extractorPromise) {
    extractorPromise = import('@xenova/transformers')
      .then(({ pipeline }) => pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2'))
      .catch((error) => {
        extractorPromise = null;
        throw error;
      });
  }
  return extractorPromise;
}

function preprocessText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function getArticleEmbeddings(articles, extractor) {
  if (!Array.isArray(articles)) throw new TypeError('articles must be an array');
  const activeExtractor = extractor || await getExtractor();
  const embeddings = [];
  const batchSize = 32;

  for (let start = 0; start < articles.length; start += batchSize) {
    const batch = articles.slice(start, start + batchSize);
    const batchEmbeddings = await Promise.all(batch.map(async (article) => {
      const text = preprocessText(String(article.title || '') + ' ' + String(article.description || ''));
      const output = await activeExtractor(text, { pooling: 'mean', normalize: true });
      if (!output?.data || typeof output.data.length !== 'number') {
        throw new Error('Embedding extractor returned an invalid embedding');
      }
      return Array.from(output.data);
    }));
    embeddings.push(...batchEmbeddings);
  }

  return embeddings;
}

async function clusterWithExtractor(articles, threshold, extractor) {
  const embeddings = await getArticleEmbeddings(articles, extractor);
  return clusterArticles(articles, embeddings, threshold);
}

async function clusterNewsArticles(articles, threshold = 0.7) {
  if (!Array.isArray(articles) || articles.length === 0) return [];
  try {
    const extractor = await getExtractor();
    return await clusterWithExtractor(articles, threshold, extractor);
  } catch (error) {
    const clusteringError = new Error(`News clustering failed: ${error.message || 'Embedding extraction failed'}`, { cause: error });
    clusteringError.code = 'NEWS_CLUSTERING_FAILED';
    throw clusteringError;
  }
}

module.exports = {
  clusterNewsArticles,
  getArticleEmbeddings,
  _test: { cosineSimilarity, clusterArticles, preprocessText, clusterWithExtractor, getArticleEmbeddings },
};
