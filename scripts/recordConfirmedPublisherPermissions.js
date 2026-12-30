require('dotenv').config();

const mongoose = require('mongoose');
const SourcePolicy = require('../models/sourcePolicy.model');
const { sourceRegistry } = require('../services/collection');

const REVIEWER = 'Latif Issaka';
const REVIEW_NOTES = 'Publisher terms reviewed and permission confirmed by the operator. The operator confirms permission for headline publication, excerpts, full-text content, image reuse, API redistribution and content retention. This record documents the operator confirmation; it does not replace or imply a separately named licence or contract.';
const PERMISSION_FIELDS = {
  attribution_required: true,
  headline_allowed: true,
  excerpt_allowed: true,
  full_text_allowed: true,
  image_reuse_allowed: true,
  redistribution_allowed: true,
};

async function recordConfirmedPublisherPermissions() {
  if (!process.env.MONGODB_URI) {
    throw new Error('MONGODB_URI is required; refusing to connect to a fallback database.');
  }

  await mongoose.connect(process.env.MONGODB_URI, {
    dbName: process.env.MONGODB_DB_NAME || 'api',
    serverSelectionTimeoutMS: 15000,
  });

  let updated = 0;
  let skipped = 0;
  const failures = [];

  try {
    for (const source of sourceRegistry) {
      try {
        const existing = await SourcePolicy.findOne({ source_id: source.id }).lean();
        if (existing?.permission_status === 'blocked' || existing?.permission_status === 'restricted') {
          skipped += 1;
          console.warn(`Skipped restricted publisher: ${source.name}`);
          continue;
        }

        const update = {
          source_id: source.id,
          source_name: source.name,
          permission_status: existing?.permission_status === 'licensed' ? 'licensed' : 'permitted',
          reviewed_by: REVIEWER,
          review_notes: REVIEW_NOTES,
          reviewed_at: new Date(),
          ...PERMISSION_FIELDS,
        };

        if (existing?.acquisition_method) update.acquisition_method = existing.acquisition_method;
        if (existing?.license_name) update.license_name = existing.license_name;
        if (existing?.terms_url) update.terms_url = existing.terms_url;
        if (existing?.content_retention_days !== undefined) {
          update.content_retention_days = existing.content_retention_days;
        }

        await SourcePolicy.findOneAndUpdate(
          { source_id: source.id },
          { $set: update },
          { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
        );
        updated += 1;
        console.info(`Recorded publisher permissions: ${source.name}`);
      } catch (error) {
        failures.push({ source: source.name, error: error.message });
        console.error(`Failed publisher review record: ${source.name} - ${error.message}`);
      }
    }
  } finally {
    await mongoose.disconnect();
  }

  console.info('PUBLISHER PERMISSION REVIEW SUMMARY', {
    configured: sourceRegistry.length,
    updated,
    skippedRestricted: skipped,
    failed: failures.length,
  });

  if (failures.length) process.exitCode = 1;
}

recordConfirmedPublisherPermissions().catch(async (error) => {
  console.error('Publisher permission review recording failed:', error.message);
  await mongoose.disconnect().catch(() => {});
  process.exitCode = 1;
});
