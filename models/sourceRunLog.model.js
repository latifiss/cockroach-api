const mongoose = require('mongoose');
const SOURCE_RUN_LOG_RETENTION_DAYS = Math.max(1, Number.parseInt(process.env.SOURCE_RUN_LOG_RETENTION_DAYS, 10) || 30);

const sourceRunLogSchema = new mongoose.Schema({
  run_id: { type: String, required: true, unique: true },
  source_id: { type: String, required: true },
  source_name: { type: String, required: true },
  domain_url: { type: String, default: '' },
  source_category: { type: String, default: 'News' },
  status: { type: String, enum: ['succeeded', 'partial', 'failed'], required: true },
  stage: { type: String, enum: ['collection', 'normalization', 'persistence', 'completed'], default: 'collection' },
  attempts: { type: Number, required: true, min: 1 },
  retry_count: { type: Number, default: 0, min: 0 },
  fetched_count: { type: Number, default: 0, min: 0 },
  parsed_count: { type: Number, default: 0, min: 0 },
  valid_count: { type: Number, default: 0, min: 0 },
  rejected_count: { type: Number, default: 0, min: 0 },
  duplicate_count: { type: Number, default: 0, min: 0 },
  new_count: { type: Number, default: 0, min: 0 },
  updated_count: { type: Number, default: 0, min: 0 },
  metadata_updated_count: { type: Number, default: 0, min: 0 },
  unchanged_count: { type: Number, default: 0, min: 0 },
  duration_ms: { type: Number, default: 0, min: 0 },
  started_at: { type: Date, required: true },
  completed_at: { type: Date, required: true },
  error_code: { type: String, default: null },
  error_message: { type: String, default: null },
  retryable: { type: Boolean, default: false },
  http_status: { type: Number, default: null },
  expires_at: { type: Date, required: true },
}, { timestamps: true, versionKey: false, collection: 'source_run_logs' });

sourceRunLogSchema.index({ source_id: 1, started_at: -1 });
sourceRunLogSchema.index({ status: 1, started_at: -1 });
sourceRunLogSchema.index({ expires_at: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.SourceRunLog || mongoose.model('SourceRunLog', sourceRunLogSchema);
