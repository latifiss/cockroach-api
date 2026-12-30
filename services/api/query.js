const { randomUUID } = require('crypto');

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const SPECIAL_REGEX_CHARACTERS = new Set(['.', '*', '+', '?', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\']);

function parsePositiveInteger(value, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value);
  if (!/^\d+$/.test(text)) return null;
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
  return Math.min(parsed, maximum);
}

function parsePagination(query = {}) {
  const page = parsePositiveInteger(query.page, 1);
  const limit = parsePositiveInteger(query.limit, DEFAULT_LIMIT, MAX_LIMIT);
  if (!page || !limit) return { error: { code: 'INVALID_PAGINATION', message: 'page and limit must be positive integers; limit cannot exceed 100.' } };
  const skip = (page - 1) * limit;
  if (!Number.isSafeInteger(skip)) return { error: { code: 'INVALID_PAGINATION', message: 'The requested page is too large.' } };
  return { page, limit, skip };
}

function parseDate(value, field) {
  if (value === undefined || value === '') return { value: null };
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) {
    return { error: { code: 'INVALID_DATE', message: field + ' must be an ISO 8601 date.' } };
  }
  const date = new Date(value);
  const dateOnly = new Date(value.slice(0, 10) + 'T00:00:00.000Z');
  if (Number.isNaN(date.getTime()) || Number.isNaN(dateOnly.getTime()) || dateOnly.toISOString().slice(0, 10) !== value.slice(0, 10)) {
    return { error: { code: 'INVALID_DATE', message: field + ' must be a valid ISO 8601 date.' } };
  }
  return { value: date };
}

function parseDateRange(query = {}) {
  const from = parseDate(query.from, 'from');
  if (from.error) return from;
  const to = parseDate(query.to, 'to');
  if (to.error) return to;
  if (from.value && to.value && from.value > to.value) return { error: { code: 'INVALID_DATE_RANGE', message: 'from must be earlier than or equal to to.' } };
  return { from: from.value, to: to.value };
}

function escapeRegex(value) {
  return [...String(value)].map((character) => SPECIAL_REGEX_CHARACTERS.has(character) ? '\\' + character : character).join('');
}

function createRequestId(req) {
  return req.get?.('x-request-id')?.slice(0, 128) || randomUUID();
}

function sendError(res, status, code, message, requestId, details) {
  return res.status(status).json({ error: { code, message, requestId, ...(details ? { details } : {}) } });
}

function sendPage(res, req, data, pagination, total) {
  return res.json({
    data,
    meta: {
      requestId: createRequestId(req),
      generatedAt: new Date().toISOString(),
      page: pagination.page,
      limit: pagination.limit,
      total,
      totalPages: Math.ceil(total / pagination.limit),
      hasMore: pagination.skip + data.length < total,
    },
  });
}

module.exports = { DEFAULT_LIMIT, MAX_LIMIT, parsePositiveInteger, parsePagination, parseDateRange, escapeRegex, createRequestId, sendError, sendPage };