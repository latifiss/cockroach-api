const mongoose = require('mongoose');

const sourceHttpCacheSchema = new mongoose.Schema({
  cache_key: { type: String, required: true, unique: true },
  source_url: { type: String, required: true },
  etag: { type: String, default: null },
  last_modified: { type: String, default: null },
  body: { type: Buffer, required: true },
  content_type: { type: String, default: 'application/xml' },
  fetched_at: { type: Date, required: true, default: Date.now },
  expires_at: { type: Date, required: true },
}, { timestamps: true, versionKey: false, collection: 'source_http_cache' });

sourceHttpCacheSchema.index({ expires_at: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.SourceHttpCache || mongoose.model('SourceHttpCache', sourceHttpCacheSchema);
