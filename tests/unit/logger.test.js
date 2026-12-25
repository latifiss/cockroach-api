const test = require('node:test');
const assert = require('node:assert/strict');
const { createLogger } = require('../../utils/logger');

test('logger emits structured JSON records and serializes errors', () => {
  const records = [];
  const sink = {
    info: (line) => records.push(JSON.parse(line)),
    error: (line) => records.push(JSON.parse(line)),
    warn: (line) => records.push(JSON.parse(line)),
    log: (line) => records.push(JSON.parse(line)),
  };
  const logger = createLogger({ level: 'debug', sink, pretty: false });
  logger.info('collection started', { runId: 'run-1' });
  logger.error('source failed', { error: new Error('offline') });
  assert.equal(records[0].message, 'collection started');
  assert.equal(records[0].runId, 'run-1');
  assert.equal(records[1].error.message, 'offline');
  assert.equal(records[1].error.name, 'Error');
  assert.match(records[1].error.stack, /offline/);
  assert.ok(records[1].timestamp);
});

test('logger emits readable emoji-prefixed messages in pretty mode', () => {
  const records = [];
  const sink = {
    info: (line) => records.push(line),
    error: (line) => records.push(line),
    warn: (line) => records.push(line),
    log: (line) => records.push(line),
  };
  const logger = createLogger({ level: 'debug', sink, pretty: true });
  logger.info('collection started', { runId: 'run-1' });
  logger.warn('source delayed');
  assert.equal(records[0], 'ℹ️ collection started');
  assert.doesNotMatch(records[0], /runId|run-1/);
  assert.match(records[1], /^⚠️ source delayed/);
});
test('logger prints a compact searchable banner with summary metrics', () => {
  const records = [];
  const sink = {
    info: (line) => records.push(line),
    error: (line) => records.push(line),
    warn: (line) => records.push(line),
    log: (line) => records.push(line),
  };
  const logger = createLogger({ level: 'info', sink, pretty: true });
  logger.banner('Intelligence batch completed', { queued: 120, inserted: 8, appended: 4 });
  const output = records.join('\\n');
  assert.match(output, /INTELLIGENCE BATCH COMPLETED/);
  assert.match(output, /queued=120/);
  assert.match(output, /inserted=8/);
  assert.match(output, /appended=4/);
});

test('logger preserves numeric metrics and includes error details in pretty mode', () => {
  const records = [];
  const sink = {
    info: (line) => records.push(line),
    error: (line) => records.push(line),
    warn: (line) => records.push(line),
    log: (line) => records.push(line),
  };
  const logger = createLogger({ level: 'debug', sink, pretty: true });
  logger.info('candidate query completed durationMs=1060');
  const error = Object.assign(new Error('connection checkout timed out'), { code: 'CONNECTION_CHECKOUT_FAILED' });
  logger.error('MongoDB operation failed', { error });

  assert.match(records[0], /durationMs=1060/);
  assert.match(records[1], /connection checkout timed out/);
  assert.match(records[1], /CONNECTION_CHECKOUT_FAILED/);
  assert.match(records[1], /stack=/);
});
