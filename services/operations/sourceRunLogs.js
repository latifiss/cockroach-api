const { randomUUID } = require('crypto');
const SourceRunLog = require('../../models/sourceRunLog.model');
const { withMongoPersistence } = require('../../utils/mongoPersistenceLimiter');
const { isRetryableSourceError } = require('../collection/collectionOrchestrator');

const RETENTION_DAYS = Math.max(1, Number.parseInt(process.env.SOURCE_RUN_LOG_RETENTION_DAYS, 10) || 30);

async function persistSourceRunLog(source, result, metrics = {}) {
  const error = metrics.processingError || result.error || null;
  const status = metrics.processingError
    ? 'failed'
    : result.status === 'failed'
      ? 'failed'
      : metrics.rejectedCount > 0
        ? 'partial'
        : 'succeeded';
  const startedAt = result.startedAt || new Date();
  const completedAt = result.completedAt || new Date();
  const errorCode = error?.code || null;
  const httpStatus = String(errorCode || '').startsWith('HTTP_') ? Number.parseInt(String(errorCode).slice(5), 10) || null : null;

  return withMongoPersistence(() => SourceRunLog.create({
    run_id: randomUUID(),
    source_id: source.id,
    source_name: source.name,
    domain_url: source.domain_url || '',
    source_category: source.source_category || 'News',
    status,
    stage: metrics.processingError ? metrics.errorStage : result.status === 'failed' ? 'collection' : 'completed',
    attempts: Math.max(1, Number(result.attempts) || 1),
    retry_count: Math.max(0, (Number(result.attempts) || 1) - 1),
    fetched_count: Number(result.articleCount) || 0,
    parsed_count: Number(result.articleCount) || 0,
    valid_count: Number(metrics.validCount) || 0,
    rejected_count: Number(metrics.rejectedCount) || 0,
    duplicate_count: Number(metrics.duplicateCount) || 0,
    new_count: Number(metrics.newCount) || 0,
    updated_count: Number(metrics.updatedCount) || 0,
    metadata_updated_count: Number(metrics.metadataUpdatedCount) || 0,
    unchanged_count: Number(metrics.unchangedCount) || 0,
    duration_ms: Number(result.durationMs) || 0,
    started_at: startedAt,
    completed_at: completedAt,
    error_code: errorCode,
    error_message: error?.message || null,
    retryable: error ? isRetryableSourceError(error) : false,
    http_status: httpStatus,
    expires_at: new Date(completedAt.getTime() + RETENTION_DAYS * 24 * 60 * 60 * 1000),
  }));
}

module.exports = { persistSourceRunLog, RETENTION_DAYS };
