const BASE_URL = String(process.env.NEWS_API_BASE_URL || '').replace(/\/+$/, '');
const API_KEY = process.env.NEWS_API_KEY || '';
const OPS_TOKEN = process.env.OPS_API_TOKEN || '';
const TIMEOUT_MS = Math.max(1000, Number.parseInt(process.env.NEWS_API_SMOKE_TIMEOUT_MS, 10) || 10000);

if (!BASE_URL || !API_KEY || !OPS_TOKEN) {
  process.stderr.write('NEWS_API_BASE_URL, NEWS_API_KEY and OPS_API_TOKEN are required.\n');
  process.exit(2);
}

async function request(path, headers = {}) {
  const response = await fetch(new URL(path, BASE_URL), {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: 'error',
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(path + ' returned HTTP ' + response.status + ': ' + JSON.stringify(body?.error || body));
  }
  return body;
}

async function run() {
  const results = [];
  const checks = [
    ['liveness', '/health/live', {}],
    ['readiness', '/health/ready', {}],
    ['version', '/api/v1/version', { 'x-api-key': API_KEY }],
    ['latest news', '/api/v1/news/latest?page=1&limit=1', { 'x-api-key': API_KEY }],
    ['stories', '/api/v1/stories?page=1&limit=1', { 'x-api-key': API_KEY }],
    ['publisher directory and rights', '/api/v1/sources', { 'x-api-key': API_KEY }],
    ['pipeline health', '/api/operations/health/summary', { Authorization: 'Bearer ' + OPS_TOKEN }],
    ['publisher policy reviews', '/api/operations/source-policies', { Authorization: 'Bearer ' + OPS_TOKEN }],
  ];

  if (process.env.NEWS_WEBHOOK_API_KEY) checks.splice(7, 0, ['webhook subscriptions', '/api/v1/webhooks', { 'x-api-key': process.env.NEWS_WEBHOOK_API_KEY }]);

  for (const [name, path, headers] of checks) {
    const body = await request(path, headers);
    if (name === 'readiness' && body.status !== 'ready') throw new Error('Readiness endpoint did not report ready');
    if (name === 'version' && body.data?.apiVersion !== 'v1') throw new Error('Version endpoint returned an unexpected API version');
    if (['latest news', 'stories', 'publisher directory and rights', 'webhook subscriptions'].includes(name) && !Array.isArray(body.data)) {
      throw new Error(path + ' did not return a data array');
    }
    if (name === 'publisher directory and rights' && !body.meta?.total) {
      throw new Error('Publisher directory returned no configured sources');
    }
    if (name === 'publisher policy reviews' && !Array.isArray(body.data)) {
      throw new Error('Publisher policy review endpoint did not return a data array');
    }
    results.push({ check: name, status: 'passed' });
  }

  process.stdout.write(JSON.stringify({
    status: 'passed',
    baseUrl: BASE_URL,
    checks: results,
    checkedAt: new Date().toISOString(),
  }, null, 2) + '\n');
}

run().catch((error) => {
  process.stderr.write(JSON.stringify({
    status: 'failed',
    message: error.message,
    checkedAt: new Date().toISOString(),
  }, null, 2) + '\n');
  process.exitCode = 1;
});
