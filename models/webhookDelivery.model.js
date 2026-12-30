const mongoose = require('mongoose');

const webhookDeliverySchema = new mongoose.Schema({
  delivery_id: { type: String, required: true, unique: true },
  event_id: { type: String, required: true, index: true },
  subscription_id: { type: String, required: true, index: true },
  client_id: { type: String, required: true, index: true },
  event_type: { type: String, required: true, index: true },
  payload: { type: mongoose.Schema.Types.Mixed, required: true },
  status: { type: String, enum: ['pending', 'running', 'delivered', 'failed'], default: 'pending', index: true },
  attempt_count: { type: Number, default: 0, min: 0 },
  next_attempt_at: { type: Date, required: true, default: Date.now, index: true },
  lease_until: { type: Date, default: null },
  last_http_status: { type: Number, default: null },
  last_error_code: { type: String, default: null },
  last_error_message: { type: String, default: null },
  delivered_at: { type: Date, default: null },
  expires_at: { type: Date, required: true },
}, { timestamps: true, versionKey: false, collection: 'webhook_deliveries' });

webhookDeliverySchema.index({ event_id: 1, subscription_id: 1 }, { unique: true });
webhookDeliverySchema.index({ status: 1, next_attempt_at: 1 });
webhookDeliverySchema.index({ expires_at: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.WebhookDelivery || mongoose.model('WebhookDelivery', webhookDeliverySchema);
