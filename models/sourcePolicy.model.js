const mongoose = require('mongoose');

const sourcePolicySchema = new mongoose.Schema({
  source_id: { type: String, required: true, unique: true },
  source_name: { type: String, required: true, trim: true },
  acquisition_method: {
    type: String,
    enum: ['unknown', 'rss_feed', 'atom_feed', 'licensed_api', 'public_dataset', 'permitted_html'],
    default: 'unknown',
  },
  permission_status: {
    type: String,
    enum: ['unverified', 'permitted', 'licensed', 'restricted', 'blocked'],
    default: 'unverified',
    index: true,
  },
  license_name: { type: String, default: null },
  terms_url: { type: String, default: null },
  attribution_required: { type: Boolean, default: true },
  headline_allowed: { type: Boolean, default: false },
  excerpt_allowed: { type: Boolean, default: false },
  full_text_allowed: { type: Boolean, default: false },
  image_reuse_allowed: { type: Boolean, default: false },
  redistribution_allowed: { type: Boolean, default: false },
  content_retention_days: { type: Number, default: null, min: 0 },
  reviewed_by: { type: String, default: null },
  review_notes: { type: String, default: null, maxlength: 2000 },
  reviewed_at: { type: Date, default: null },
  review_due_at: { type: Date, default: null, index: true },
}, { timestamps: true, versionKey: false, collection: 'source_policies' });

sourcePolicySchema.index({ permission_status: 1, review_due_at: 1 });

module.exports = mongoose.models.SourcePolicy || mongoose.model('SourcePolicy', sourcePolicySchema);
