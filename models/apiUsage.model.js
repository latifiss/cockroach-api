const mongoose = require('mongoose');

const apiUsageSchema = new mongoose.Schema({
  bucket_key: { type: String, required: true, unique: true },
  subject_id: { type: String, required: true, index: true },
  bucket_type: { type: String, enum: ['minute', 'day', 'month'], required: true },
  bucket_start: { type: Date, required: true },
  count: { type: Number, default: 0, min: 0 },
  expires_at: { type: Date, required: true },
}, { timestamps: true, versionKey: false, collection: 'api_usage_buckets' });

apiUsageSchema.index({ expires_at: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.ApiUsage || mongoose.model('ApiUsage', apiUsageSchema);
