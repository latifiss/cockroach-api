const mongoose = require('mongoose');

const webhookSubscriptionSchema = new mongoose.Schema({
  subscription_id: { type: String, required: true, unique: true },
  client_id: { type: String, required: true, index: true },
  url: { type: String, required: true },
  secret_ciphertext: { type: String, required: true },
  secret_iv: { type: String, required: true },
  secret_tag: { type: String, required: true },
  event_types: { type: [String], required: true },
  status: { type: String, enum: ['active', 'disabled'], default: 'active', index: true },
  created_at: { type: Date, required: true, default: Date.now },
  disabled_at: { type: Date, default: null },
}, { timestamps: true, versionKey: false, collection: 'webhook_subscriptions' });

webhookSubscriptionSchema.index({ client_id: 1, status: 1 });

module.exports = mongoose.models.WebhookSubscription || mongoose.model('WebhookSubscription', webhookSubscriptionSchema);
