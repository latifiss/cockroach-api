const router = require('express').Router();
const {
  authorizeOperations,
  getSourcePolicies,
  updateSourcePolicy,
  listApiClients,
  createApiClient,
  rotateApiClientKey,
  revokeApiClient,
  getHealthSummary,
  getPipelineHealth,
  getSourceHealth,
  getSourceFailures,
  getSourceDetail,
  getSourceRunHistory,
  requestSourceCheck,
  getSourceCheckRequest,
  getCollectionRuns,
  getCollectionRun,
} = require('../controllers/operations.controller');

router.use(authorizeOperations);
router.get('/source-policies', getSourcePolicies);
router.put('/sources/:sourceId/policy', updateSourcePolicy);
router.get('/api-clients', listApiClients);
router.post('/api-clients', createApiClient);
router.post('/api-clients/:clientId/rotate', rotateApiClientKey);
router.post('/api-clients/:clientId/revoke', revokeApiClient);
router.get('/health/summary', getHealthSummary);
router.get('/health/pipeline', getPipelineHealth);
router.get('/sources/failures', getSourceFailures);
router.get('/sources/history', getSourceRunHistory);
router.get('/source-checks/:requestId', getSourceCheckRequest);
router.post('/sources/:sourceId/check', requestSourceCheck);
router.get('/sources/:sourceId', getSourceDetail);
router.get('/sources', getSourceHealth);
router.get('/collections', getCollectionRuns);
router.get('/collections/:id', getCollectionRun);

module.exports = router;
