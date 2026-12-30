require('dotenv').config();
const express = require('express');
const cors = require('cors');
const cluster = require('cluster');
const os = require('os');
const { connectDB, ensureApplicationIndexes, isDBConnected, mongoose } = require('./db');
const { loadRuntimeConfig } = require('./config/runtime');
const { createLogger } = require('./utils/logger');

const config = loadRuntimeConfig();
const logger = createLogger();
require('./services/collection/rssTransport');
const latestRouter = require('./routes/news/latest.routes');
const clusterRouter = require('./routes/news/cluster.routes');
const feedRouter = require('./routes/news/feed.routes');
const articleRouter = require('./routes/news/articles.routes');
const newsRouter = require('./routes/news/news.routes');
const operationsRouter = require('./routes/operations.routes');
const v1Router = require('./routes/v1.routes');
const { startSourcePolling, stopSourcePolling, getDistributedSourcePollingStatus } = require('./services/collection/sourcePollingService');

if (cluster.isPrimary) {
  logger.info('Primary process started', { pid: process.pid });
  const workerCount = Math.min(os.cpus().length, 4);
  let shuttingDown = false;

  const schedulerWorkers = new Set();
  function forkWorker(isScheduler = false) {
    const worker = cluster.fork({ SCHEDULER_WORKER: isScheduler ? 'true' : 'false' });
    if (isScheduler) schedulerWorkers.add(worker.id);
    return worker;
  }

  for (let index = 0; index < workerCount; index += 1) forkWorker(index === 0);

  cluster.on('exit', (worker, code, signal) => {
    const wasScheduler = schedulerWorkers.delete(worker.id);
    logger.error('API worker exited', { workerId: worker.id, pid: worker.process.pid, code, signal });
    if (!shuttingDown) forkWorker(wasScheduler);
  });

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Primary process shutting down');
    for (const worker of Object.values(cluster.workers)) worker?.process.kill('SIGTERM');
    setTimeout(() => process.exit(0), 10000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
} else {
  let server;
  let shuttingDown = false;
  const app = express();

  app.use(cors());
  app.use(express.json({ limit: '10kb' }));
  app.use(express.urlencoded({ extended: true, limit: '10kb' }));
  app.use('/api/news', latestRouter);
  app.use('/api/news/cluster', clusterRouter);
  app.use('/api/news/feed', feedRouter);
  app.use('/api/articles', articleRouter);
  app.use('/api/news-feed', newsRouter);
  app.use('/api/operations', operationsRouter);
  app.use('/api/v1', v1Router);

  app.get('/health/live', (req, res) => res.status(200).json({ status: 'alive', pid: process.pid }));
  app.get('/health/ready', async (req, res) => {
    const ready = isDBConnected();
    let sourcePolling = null;
    if (ready) {
      try {
        sourcePolling = await getDistributedSourcePollingStatus();
      } catch (error) {
        logger.error('Failed to read distributed source polling status', { error });
        sourcePolling = { leaseActive: false, error: error.message };
      }
    }
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not_ready',
      dependencies: { mongodb: ready ? 'connected' : 'disconnected' },
      source_polling: sourcePolling,
    });
  });
  app.get('/health', (req, res) => {
    const ready = isDBConnected();
    res.status(ready ? 200 : 503).json({
      status: ready ? 'healthy' : 'degraded',
      pid: process.pid,
      dependencies: { mongodb: ready ? 'connected' : 'disconnected' },
    });
  });

  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('API worker shutting down', { signal, pid: process.pid });
    await stopSourcePolling().catch((error) => logger.error('Source polling shutdown failed', { error }));
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    process.exit(0);
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  server = app.listen(config.port, async () => {
    logger.info('API worker listening', { pid: process.pid, port: config.port, workerId: cluster.worker.id });
    try {
      await connectDB();
      if (process.env.SCHEDULER_WORKER === 'true') {
        await ensureApplicationIndexes();
        const sourcePollingStarted = await startSourcePolling();
        if (sourcePollingStarted) {
          logger.info('Continuous source ingestion started', { workerId: cluster.worker.id });
        } else {
          logger.warn('Continuous source ingestion was not started because another application instance owns the polling lease');
        }
      }
    } catch (error) {
      logger.error('Worker initialization failed', { error });
      server.close(() => process.exit(1));
    }
  });
}
