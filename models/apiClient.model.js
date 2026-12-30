const mongoose = require('mongoose');

const apiClientSchema = new mongoose.Schema({
  client_id: { type: String, required: true, unique: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  key_hash: { type: String, required: true, unique: true, select: false },
  key_prefix: { type: String, required: true, index: true },
  status: { type: String, enum: ['active', 'revoked'], default: 'active', index: true },
  scopes: { type: [String], default: ['news:read', 'stories:read', 'sources:read'] },
  rate_limit_per_minute: { type: Number, default: 60, min: 1, max: 10000 },
  quota_per_day: { type: Number, default: 10000, min: 1, max: 10000000 },
  quota_per_month: { type: Number, default: 100000, min: 1, max: 100000000 },
  expires_at: { type: Date, default: null },
  last_used_at: { type: Date, default: null },
  revoked_at: { type: Date, default: null },
}, { timestamps: true, versionKey: false, collection: 'api_clients' });

module.exports = mongoose.models.ApiClient || mongoose.model('ApiClient', apiClientSchema);
