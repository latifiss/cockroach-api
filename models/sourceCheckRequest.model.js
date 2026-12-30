const mongoose = require('mongoose');
const RETENTION_DAYS = Math.max(1, Number.parseInt(process.env.SOURCE_CHECK_REQUEST_RETENTION_DAYS, 10) || 3);

const sourceCheckRequestSchema = new mongoose.Schema({
  request_id: { type: String, required: true, unique: true },
  source_id: { type: String, required: true, index: true },
  source_name: { type: String, required: true },
  status: { type: String, enum: ['pending', 'running', 'completed', 'failed'], default: 'pending', index: true },
  result_status: { type: String, enum: ['succeeded', 'partial', 'failed'], default: null },
  requested_at: { type: Date, required: true, default: Date.now },
  started_at: { type: Date, default: null },
  completed_at: { type: Date, default: null },
  source_run_id: { type: String, default: null },
  error_code: { type: String, default: null },
  error_message: { type: String, default: null },
  expires_at: { type: Date, required: true },
}, { timestamps: true, versionKey: false, collection: 'source_check_requests' });

sourceCheckRequestSchema.index({ status: 1, requested_at: 1 });
sourceCheckRequestSchema.index({ expires_at: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.SourceCheckRequest || mongoose.model('SourceCheckRequest', sourceCheckRequestSchema);
