const mongoose = require('mongoose');
const { SOURCE_CATEGORIES } = require('../utils/sourceConfig');
const Schema = mongoose.Schema;

const latestSchema = new Schema(
  {
    article_id: { type: String, required: true },
    stamp: { type: String },
    title: { type: String, required: true, trim: true },
    isFirstParty: { type: Boolean, required: true, enum: [true, false], default: false },
    description: { type: String, required: false },
    content: { type: String, required: false },
    categories: [{ type: String, trim: true }],
    relevance_score: { type: Number, default: 1 },
    isBreaking: { type: Boolean, required: true, enum: [true, false], default: false },
    label: { type: String, required: false, trim: true },
    has_image: { type: Boolean, required: true, enum: [true, false], default: true },
    source_name: { type: String, required: true, trim: true, default: 'Ghanaian web' },
    meta: { type: String, trim: true, default: '' },
    meta_title: { type: String, required: true, trim: true, default: '' },
    meta_description: { type: String, required: true, trim: true, default: '' },
    source_tags: { type: [String], default: [] },
    creator: { type: String, default: '' },
    slug: { type: String, required: true, trim: true, unique: true },
    image_url: { type: String, required: false },
    link: { type: String, default: '' },
    canonical_url: { type: String, default: '' },
    first_seen_at: { type: Date, default: Date.now },
    published_at: { type: Date, default: null },
    source_origin: { type: String, default: 'Ghana' },
    source_id: { type: String, required: true, default: 'Ghweb1234567899' },
    publisher_id: { type: String, default: '' },
    collector_id: { type: String, default: '' },
    domain_url: { type: String, default: '' },
    source_category: { type: String, enum: [...SOURCE_CATEGORIES], default: 'News' },
    source_credibility: { type: Number, default: null },
    source_link: { type: String, default: '' },
  },
  { timestamps: true }
);

latestSchema.index({ article_id: 1 }, { name: 'latest_article_id_idx' });
latestSchema.index({ published_at: -1 }, { name: 'latest_published_at_idx' });
latestSchema.index({ source_id: 1, published_at: -1, first_seen_at: -1 }, { name: 'latest_source_published_idx' });
latestSchema.index({ categories: 1, published_at: -1 }, { name: 'latest_category_published_idx' });
latestSchema.index({ source_tags: 1, published_at: -1 }, { name: 'latest_source_tag_published_idx' });
latestSchema.index({ source_category: 1, published_at: -1 }, { name: 'latest_source_category_published_idx' });
latestSchema.index(
  { first_seen_at: -1, published_at: -1 },
  { name: 'latest_first_seen_published_at_idx' }
);

const Latest = mongoose.models.Latest || mongoose.model('Latest', latestSchema);

module.exports = Latest;
