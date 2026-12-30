const router = require('express').Router();
const {
  authorizeOperations,
  getHealthSummary,
  getPipelineHealth,
  getSourceHealth,
  getSourceFailures,
  getSourceDetail,
  getSourceRunHistory,
  getCollectionRuns,
  getCollectionRun,
} = require('../controllers/operations.controller');

router.use(authorizeOperations);
router.get('/health/summary', getHealthSummary);
router.get('/health/pipeline', getPipelineHealth);
router.get('/sources/failures', getSourceFailures);
router.get('/sources/history', getSourceRunHistory);
router.get('/sources/:sourceId', getSourceDetail);
router.get('/sources', getSourceHealth);
router.get('/collections', getCollectionRuns);
router.get('/collections/:id', getCollectionRun);

module.exports = router;
