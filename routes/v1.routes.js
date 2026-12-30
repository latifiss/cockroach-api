const router = require('express').Router();
const news = require('../controllers/api/v1News.controller');
const stories = require('../controllers/api/v1Stories.controller');
const sources = require('../controllers/api/v1Sources.controller');
const health = require('../controllers/api/v1Health.controller');
const webhooks = require('../controllers/api/v1Webhooks.controller');
const { createApiAccessMiddleware } = require('../middleware/apiAccess');

router.use(createApiAccessMiddleware());

router.use((req, res, next) => {
  if (req.method === 'GET' && req.path !== '/health' && req.path !== '/version') {
    res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
  }
  next();
});

router.get('/news/latest', news.getLatestNews);
router.get('/news/search', news.searchNews);
router.get('/news/category/:category', news.getCategoryNews);
router.get('/news/source/:sourceId', news.getSourceNews);
router.get('/news/:articleId/related', news.getRelatedArticles);
router.get('/news/:articleId', news.getArticle);

router.get('/stories', stories.listStories);
router.get('/stories/:storyId/articles', stories.getStoryArticles);
router.get('/stories/:storyId/timeline', stories.getStoryTimeline);
router.get('/stories/:storyId/sources', stories.getStorySources);
router.get('/stories/:storyId', stories.getStory);

router.get('/sources', sources.listSources);
router.get('/webhooks', webhooks.listWebhooks);
router.post('/webhooks', webhooks.createWebhook);
router.delete('/webhooks/:subscriptionId', webhooks.deleteWebhook);
router.post('/webhooks/:subscriptionId/rotate-secret', webhooks.rotateWebhookSecret);
router.get('/webhooks/:subscriptionId/deliveries', webhooks.getWebhookDeliveries);
router.get('/health', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  return health.getHealth(req, res, next);
});
router.get('/version', (req, res) => res.json({ data: { apiVersion: 'v1', service: 'thenewsapi' }, meta: { generatedAt: new Date().toISOString() } }));

module.exports = router;
