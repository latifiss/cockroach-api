const axios = require('axios');
const rawAxios = axios.create();
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const http = require('http');
const https = require('https');
const Parser = require('rss-parser');
const SourceHttpCache = require('../../models/sourceHttpCache.model');

const MAX_RESPONSE_BYTES = Math.max(1024, Number.parseInt(process.env.SOURCE_MAX_RESPONSE_BYTES, 10) || 5 * 1024 * 1024);
const REQUEST_TIMEOUT_MS = Math.max(1000, Number.parseInt(process.env.COLLECTION_TIMEOUT_MS, 10) || 20000);
const CACHE_RETENTION_DAYS = Math.max(1, Number.parseInt(process.env.SOURCE_HTTP_CACHE_RETENTION_DAYS, 10) || 30);
const MAX_REDIRECTS = 3;
const USER_AGENT = process.env.SOURCE_HTTP_USER_AGENT || 'TheNewsAPI/1.0 (+https://theghanaianweb.com; contact: support@theghanaianweb.com)';

function isBlockedAddress(address) {
  const family = net.isIP(address);
  if (family === 4) {
    const octets = address.split('.').map(Number);
    const [a, b] = octets;
    const third = octets[2];
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && (b === 0 || b === 168))
      || (a === 198 && (b === 18 || b === 19 || (b === 51 && third === 100)))
      || (a === 203 && b === 0 && third === 113);
  }
  if (family === 6) {
    const normalized = address.toLowerCase();
    if (normalized.startsWith('::ffff:')) {
      const mapped = normalized.slice(7);
      if (net.isIP(mapped) === 4) return isBlockedAddress(mapped);
    }
    return normalized === '::' || normalized === '::1'
      || normalized.startsWith('2001:db8:')
      || normalized.startsWith('fc') || normalized.startsWith('fd')
      || normalized.startsWith('fe8') || normalized.startsWith('fe9')
      || normalized.startsWith('fea') || normalized.startsWith('feb')
      || normalized.startsWith('::ffff:127.')
      || normalized.startsWith('::ffff:10.')
      || normalized.startsWith('::ffff:192.168.');
  }
  return true;
}

async function resolvePublicHost(hostname) {
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
    const error = new Error('Publisher URL resolves to a restricted host');
    error.code = 'SSRF_BLOCKED';
    throw error;
  }
  const literalFamily = net.isIP(hostname);
  const addresses = literalFamily
    ? [{ address: hostname, family: literalFamily }]
    : await dns.lookup(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => isBlockedAddress(address))) {
    const error = new Error('Publisher URL resolves to a restricted network address');
    error.code = 'SSRF_BLOCKED';
    throw error;
  }
  return addresses[0];
}

function validatePublisherUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw Object.assign(new Error('Invalid publisher feed URL'), { code: 'INVALID_SOURCE_URL' });
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw Object.assign(new Error('Publisher feed URL must use HTTP(S) without embedded credentials'), { code: 'INVALID_SOURCE_URL' });
  }
  return url;
}

function cacheKey(url) {
  return crypto.createHash('sha256').update(url.toString()).digest('hex');
}

function sanitizedUrl(url) {
  const safe = new URL(url.toString());
  safe.search = '';
  safe.hash = '';
  return safe.toString();
}

async function requestFeed(urlValue, options = {}) {
  let url = validatePublisherUrl(urlValue);
  let key = cacheKey(url);
  const cache = options.cacheModel || SourceHttpCache;
  let cached = await cache.findOne({ cache_key: key }).lean();
  const maxBytes = options.maxBytes || MAX_RESPONSE_BYTES;
  const timeoutMs = options.timeoutMs || REQUEST_TIMEOUT_MS;

  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
    const resolved = await (options.resolveHost || resolvePublicHost)(url.hostname);
    if (!resolved?.address || isBlockedAddress(resolved.address)) {
      throw Object.assign(new Error('Publisher URL resolves to a restricted network address'), { code: 'SSRF_BLOCKED' });
    }
    const headers = {
      'User-Agent': options.userAgent || USER_AGENT,
      Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, application/json;q=0.8, */*;q=0.5',
      'Accept-Encoding': 'gzip, deflate, br',
    };
    if (cached?.etag) headers['If-None-Match'] = cached.etag;
    if (cached?.last_modified) headers['If-Modified-Since'] = cached.last_modified;

    const lookup = (hostname, lookupOptions, callback) => {
      callback(null, resolved.address, resolved.family);
    };
    const response = await (options.httpClient || rawAxios).request({
      method: 'GET',
      url: url.toString(),
      headers,
      timeout: timeoutMs,
      responseType: 'arraybuffer',
      maxContentLength: maxBytes,
      maxBodyLength: maxBytes,
      maxRedirects: 0,
      decompress: true,
      proxy: false,
      validateStatus: (status) => (status >= 200 && status < 300) || status === 304 || [301, 302, 303, 307, 308].includes(status),
      httpAgent: new http.Agent({ keepAlive: false, lookup }),
      httpsAgent: new https.Agent({ keepAlive: false, lookup }),
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.location;
      if (!location || redirect === MAX_REDIRECTS) {
        throw Object.assign(new Error('Publisher redirect limit exceeded'), { code: 'REDIRECT_LIMIT' });
      }
      url = validatePublisherUrl(new URL(location, url).toString());
      key = cacheKey(url);
      cached = await cache.findOne({ cache_key: key }).lean();
      continue;
    }

    if (response.status === 304) {
      if (cached?.body?.length) {
        await cache.updateOne({ cache_key: key }, { $set: { fetched_at: new Date() } });
        return { body: Buffer.from(cached.body), status: 304, headers: response.headers, url: sanitizedUrl(url), notModified: true };
      }
      cached = null;
      continue;
    }

    const body = Buffer.from(response.data || []);
    const declaredLength = Number(response.headers['content-length']);
    if ((Number.isFinite(declaredLength) && declaredLength > maxBytes) || body.length > maxBytes) {
      throw Object.assign(new Error('Publisher response exceeded the configured size limit'), { code: 'RESPONSE_TOO_LARGE' });
    }

    const expiresAt = new Date(Date.now() + CACHE_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    await cache.updateOne(
      { cache_key: key },
      {
        $set: {
          source_url: sanitizedUrl(url),
          etag: response.headers.etag || null,
          last_modified: response.headers['last-modified'] || null,
          body,
          content_type: response.headers['content-type'] || 'application/xml',
          fetched_at: new Date(),
          expires_at: expiresAt,
        },
      },
      { upsert: true }
    );
    return { body, status: response.status, headers: response.headers, url: sanitizedUrl(url), notModified: false };
  }

  throw Object.assign(new Error('Publisher redirect limit exceeded'), { code: 'REDIRECT_LIMIT' });
}

async function parseRssUrl(parser, url, options = {}) {
  const response = await requestFeed(url, options);
  return parser.parseString(response.body.toString('utf8'));
}

if (!Parser.prototype.__theNewsApiSafeTransport) {
  Parser.prototype.parseURL = function parseURL(url) {
    return parseRssUrl(this, url);
  };
  Object.defineProperty(Parser.prototype, '__theNewsApiSafeTransport', { value: true });
}


function restoreAxiosResponseData(response, responseType) {
  const body = Buffer.isBuffer(response.data) ? response.data : Buffer.from(response.data || []);
  if (responseType === 'arraybuffer' || responseType === 'blob') return body;
  const text = body.toString('utf8');
  if (responseType === 'text') return text;
  const contentType = String(response.headers?.['content-type'] || '').toLowerCase();
  if (responseType === 'json' || (!responseType && contentType.includes('json'))) {
    try {
      return JSON.parse(text);
    } catch {
      if (responseType === 'json') throw Object.assign(new Error('Publisher returned invalid JSON'), { code: 'INVALID_SOURCE_RESPONSE' });
    }
  }
  return text;
}

function installSafeAxiosTransport(client = axios) {
  if (client.__theNewsApiSafeTransport) return;
  client.interceptors.request.use(async (config) => {
    if (config.__skipPublisherTransport || !['http:', 'https:'].includes(new URL(config.url, config.baseURL).protocol)) return config;
    if (String(config.method || 'get').toLowerCase() !== 'get') return config;

    const responseType = config.__publisherOriginalResponseType === '__default__'
      ? undefined
      : config.__publisherOriginalResponseType || config.responseType;
    config.__publisherOriginalResponseType = responseType || '__default__';
    if (responseType === 'stream') {
      throw Object.assign(new Error('Streaming publisher responses are not supported by the bounded transport'), { code: 'UNBOUNDED_SOURCE_RESPONSE' });
    }
    const requestUrl = new URL(client.getUri(config));
    const url = validatePublisherUrl(requestUrl.toString());
    const transportOptions = config.__publisherTransportOptions || {};
    const resolved = await (transportOptions.resolveHost || resolvePublicHost)(url.hostname);
    if (!resolved?.address || isBlockedAddress(resolved.address)) {
      throw Object.assign(new Error('Publisher URL resolves to a restricted network address'), { code: 'SSRF_BLOCKED' });
    }
    const cacheModel = transportOptions.cacheModel || SourceHttpCache;
    const key = cacheKey(url);
    const headers = config.headers || {};
    const cacheEnabled = !headers.Authorization && !headers.authorization && !headers.Cookie && !headers.cookie;
    const cached = cacheEnabled ? await cacheModel.findOne({ cache_key: key }).lean() : null;
    if (cached?.etag && !headers['If-None-Match'] && !headers['if-none-match']) headers['If-None-Match'] = cached.etag;
    if (cached?.last_modified && !headers['If-Modified-Since'] && !headers['if-modified-since']) headers['If-Modified-Since'] = cached.last_modified;

    config.url = url.toString();
    config.baseURL = undefined;
    config.params = undefined;
    config.headers = headers;
    config.headers['User-Agent'] ||= USER_AGENT;
    config.headers['Accept-Encoding'] ||= 'gzip, deflate, br';
    config.timeout = Math.min(Number(config.timeout) || REQUEST_TIMEOUT_MS, REQUEST_TIMEOUT_MS);
    const configuredContentLimit = Number(config.maxContentLength);
    const configuredBodyLimit = Number(config.maxBodyLength);
    config.maxContentLength = configuredContentLimit > 0 ? Math.min(configuredContentLimit, MAX_RESPONSE_BYTES) : MAX_RESPONSE_BYTES;
    config.maxBodyLength = configuredBodyLimit > 0 ? Math.min(configuredBodyLimit, MAX_RESPONSE_BYTES) : MAX_RESPONSE_BYTES;
    config.maxRedirects = 0;
    config.proxy = false;
    config.responseType = 'arraybuffer';
    config.validateStatus = (status) => (status >= 200 && status < 400) || status === 304;
    const lookup = (hostname, lookupOptions, callback) => callback(null, resolved.address, resolved.family);
    config.httpAgent = new http.Agent({ keepAlive: false, lookup });
    config.httpsAgent = new https.Agent({ keepAlive: false, lookup });
    config.__publisherTransport = {
      key,
      cached,
      url: sanitizedUrl(url),
      responseType,
      redirectCount: config.__publisherRedirectCount || 0,
      cacheModel,
      cacheEnabled,
    };
    return config;
  });

  client.interceptors.response.use(async (response) => {
    const state = response.config.__publisherTransport;
    if (!state) return response;
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers?.location;
      if (!location || state.redirectCount >= MAX_REDIRECTS) {
        throw Object.assign(new Error('Publisher redirect limit exceeded'), { code: 'REDIRECT_LIMIT' });
      }
      const nextUrl = validatePublisherUrl(new URL(location, response.config.url).toString());
      const nextConfig = {
        ...response.config,
        url: nextUrl.toString(),
        __publisherRedirectCount: state.redirectCount + 1,
        headers: { ...response.config.headers },
      };
      delete nextConfig.headers['If-None-Match'];
      delete nextConfig.headers['If-Modified-Since'];
      delete nextConfig.headers['if-none-match'];
      delete nextConfig.headers['if-modified-since'];
      delete nextConfig.__publisherTransport;
      return client.request(nextConfig);
    }

    let body;
    if (response.status === 304) {
      if (!state.cached?.body?.length) {
        throw Object.assign(new Error('Publisher returned 304 without a cached response body'), { code: 'CACHE_MISS_304' });
      }
      body = Buffer.from(state.cached.body);
      if (state.cacheEnabled) await state.cacheModel.updateOne({ cache_key: state.key }, { $set: { fetched_at: new Date() } });
      response.status = 200;
    } else {
      body = Buffer.from(response.data || []);
      if (body.length > MAX_RESPONSE_BYTES) {
        throw Object.assign(new Error('Publisher response exceeded the configured size limit'), { code: 'RESPONSE_TOO_LARGE' });
      }
      const declaredLength = Number(response.headers?.['content-length']);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
        throw Object.assign(new Error('Publisher response exceeded the configured size limit'), { code: 'RESPONSE_TOO_LARGE' });
      }
      if (state.cacheEnabled) await state.cacheModel.updateOne(
        { cache_key: state.key },
        {
          $set: {
            source_url: state.url,
            etag: response.headers?.etag || null,
            last_modified: response.headers?.['last-modified'] || null,
            body,
            content_type: response.headers?.['content-type'] || 'application/octet-stream',
            fetched_at: new Date(),
            expires_at: new Date(Date.now() + CACHE_RETENTION_DAYS * 86400000),
          },
        },
        { upsert: true }
      );
    }
    response.data = restoreAxiosResponseData({ ...response, data: body }, state.responseType);
    return response;
  });

  Object.defineProperty(client, '__theNewsApiSafeTransport', { value: true });
}

const originalAxiosCreate = axios.create.bind(axios);
axios.create = function createSafeAxiosInstance(config) {
  const instance = originalAxiosCreate(config);
  installSafeAxiosTransport(instance);
  return instance;
};

installSafeAxiosTransport(axios);

module.exports = {
  requestFeed,
  parseRssUrl,
  validatePublisherUrl,
  resolvePublicHost,
  isBlockedAddress,
  MAX_RESPONSE_BYTES,
  installSafeAxiosTransport,
};
