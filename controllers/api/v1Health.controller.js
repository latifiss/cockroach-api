const { isDBConnected } = require('../../db');

function getHealth(req, res) {
  const databaseConnected = isDBConnected();
  const status = databaseConnected ? 'healthy' : 'degraded';
  return res.status(databaseConnected ? 200 : 503).json({
    data: {
      status,
      dependencies: { database: databaseConnected ? 'connected' : 'unavailable' },
    },
    meta: { generatedAt: new Date().toISOString() },
  });
}

module.exports = { getHealth };
