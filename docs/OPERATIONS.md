# News Aggregation Operations

## Runtime configuration

| Variable | Default | Purpose |
|---|---:|---|
| NODE_ENV | development | Runtime environment |
| PORT | 5000 | HTTP server port |
| MONGODB_URI | — | MongoDB connection URI |
| MONGODB_DB_NAME | api | MongoDB database name |
| MONGODB_API_MAX_POOL_SIZE | 3 | API worker MongoDB pool size |
| MONGODB_SCHEDULER_MAX_POOL_SIZE | 6 | Scheduler worker MongoDB pool size |
| MONGO_PERSISTENCE_CONCURRENCY | 3 | Bounded concurrent MongoDB persistence operations |
| COLLECTION_CONCURRENCY | 8 | Maximum concurrent publisher adapters |
| SOURCE_DOMAIN_CONCURRENCY | 2 | Maximum concurrent collectors for the same normalized publisher host |
| CLUSTER_CANDIDATE_CONCURRENCY | 4 | Maximum concurrent story-cluster candidate searches |
| COLLECTION_TIMEOUT_MS | 20000 | Per-attempt publisher timeout |
| SOURCE_MAX_RESPONSE_BYTES | 5242880 | Maximum decompressed publisher response body in bytes |
| SOURCE_HTTP_CACHE_RETENTION_DAYS | 30 | TTL for publisher ETag/Last-Modified validators and cached feed bodies |
| SOURCE_HTTP_USER_AGENT | TheNewsAPI/1.0 | Descriptive publisher request identity and contact information |
| COLLECTION_RETRY_ATTEMPTS | 1 | Maximum retries after a failed attempt |
| COLLECTION_RETRY_DELAY_MS | 500 | Base retry delay |
| SOURCE_POLL_INTERVAL_MS | 300000 | Per-source polling interval in milliseconds |
| INTELLIGENCE_DEBOUNCE_MS | 10000 | Delay for batching newly persisted article IDs before story processing |
| INTELLIGENCE_LOOKBACK_HOURS | 6 | Recent article lookback used by incremental story processing |
| INTELLIGENCE_ARTICLE_LIMIT | 1000 | Maximum article candidates loaded per intelligence batch |
| SOURCE_RUN_LOG_RETENTION_DAYS | 3 | Detailed per-source run log retention |
| SOURCE_CHECK_REQUEST_RETENTION_DAYS | 3 | Manual source check request retention |
| OPS_API_TOKEN | — | Bearer token protecting operational endpoints and API client administration |
| API_AUTH_REQUIRED | true in production | Require an API key for versioned read endpoints |
| API_IP_RATE_LIMIT_PER_MINUTE | 120 | Distributed per-IP limit for unauthenticated development access |
| WEBHOOK_ENCRYPTION_KEY | — | Base64-encoded 32-byte AES-256-GCM key for webhook signing-secret encryption |
| WEBHOOK_DELIVERY_RETENTION_DAYS | 30 | Webhook delivery history retention |
| WEBHOOK_TIMEOUT_MS | 10000 | Per-attempt webhook destination timeout |
| SOURCE_MAX_RESPONSE_BYTES | 5242880 | Maximum publisher response body size |
| SOURCE_HTTP_CACHE_RETENTION_DAYS | 30 | Conditional publisher feed cache retention |
| SOURCE_HTTP_USER_AGENT | TheNewsAPI/1.0 | Publisher request identity |

Set a long, random `OPS_API_TOKEN` before exposing operations routes. When it is not configured, operations routes return 404 rather than exposing operational data.

## API client access

The versioned read API accepts `x-api-key`. Production requires keys by default; set `API_AUTH_REQUIRED=false` only when deliberately operating a public, IP-limited development/read surface. Keys are generated with 256 bits of randomness and only SHA-256 hashes are stored. A key is shown once at creation or rotation. Operations endpoints for client administration require the existing `OPS_API_TOKEN` and support listing, creation, rotation and revocation. Client scopes are `news:read`, `stories:read` and `sources:read`. Minute rate limits and daily/monthly quotas are enforced with MongoDB atomic usage buckets shared across API workers. Rate-limit responses return HTTP 429 and `Retry-After`.

## Operational endpoints

All endpoints below require `Authorization: Bearer <OPS_API_TOKEN>`.

| Endpoint | Purpose |
|---|---|
| `GET /api/operations/source-policies` | Review status and rights metadata for configured publishers |
| `PUT /api/operations/sources/:sourceId/policy` | Record or update publisher permission and licensing review |
| `GET /api/operations/api-clients` | List API clients without secret hashes |
| `POST /api/operations/api-clients` | Create a client and reveal its API key once |
| `POST /api/operations/api-clients/:clientId/rotate` | Rotate a client key and invalidate the previous key |
| `POST /api/operations/api-clients/:clientId/revoke` | Revoke a client key |
| `GET /api/operations/health/summary` | Configured source health, active source-polling state, queue metrics and recent pipeline state |
| `GET /api/operations/health/pipeline` | Pipeline lifecycle, source-polling lease, current stage and recent persisted runs |
| `GET /api/operations/sources?page=1&limit=20&status=healthy` | Paginated current source health |
| `GET /api/operations/sources/failures` | Degraded and failing sources |
| `GET /api/operations/sources/history?sourceId=...&status=failed` | Paginated source attempt history |
| `GET /api/operations/sources/:sourceId` | Current source status and latest ten attempts |
| `POST /api/operations/sources/:sourceId/check` | Queue an immediate publisher recheck in the leased worker |
| `GET /api/operations/source-checks/:requestId` | Read the queued check status and resulting source run |
| `GET /api/operations/collections` | Legacy batch collection-run history |
| `GET /api/operations/collections/:id` | Source outcomes for a legacy collection run |

Source health statuses are `healthy`, `degraded`, `failing`, and `unknown`. A successful fetch with no new articles is not automatically a failure.

## Webhook delivery

Webhook subscriptions are managed with an API key carrying the `webhooks:manage` scope. The signing secret is returned once and encrypted at rest with AES-256-GCM; configure a base64-encoded 32-byte `WEBHOOK_ENCRYPTION_KEY` and keep it in the deployment secret store. Destinations must be HTTPS, must not contain query strings or fragments, and are checked against DNS/IP-based SSRF restrictions at creation and delivery. Redirects and ambient proxies are disabled. The scheduler lease owner processes the durable outbox. Payloads are HMAC-SHA256 signed with timestamp and event ID headers. Delivery attempts use bounded timeouts, capped exponential retry with Retry-After support, a ten-attempt ceiling and TTL retention. Supported event today: `story.updated`. Delivery history excludes payload bodies and signing secrets.

## Publisher HTTP acquisition

RSS adapters using `rss-parser.parseURL` and custom Axios GET adapters are routed through the shared HTTP transport. It sends ETag and Last-Modified validators, reuses cached response bodies for HTTP 304, limits decompressed response size and request time, disables automatic redirects and ambient proxies, validates each redirect, rejects non-HTTP schemes and embedded URL credentials, blocks private/reserved DNS destinations, pins resolved addresses for each request, and uses a descriptive User-Agent. Cached response bodies and validators expire after `SOURCE_HTTP_CACHE_RETENTION_DAYS`. Unbounded streaming Axios responses are rejected. Native fetch/custom clients must use `requestFeed` or an equivalent reviewed transport; TalkSport has been migrated to the shared RSS path.

## Publisher rights and permissions

Rights reviews are stored in the `source_policies` collection. Operations users can inspect configured sources with `GET /api/operations/source-policies` and record a review with `PUT /api/operations/sources/:sourceId/policy`. The policy records acquisition method, permission status, license and terms URL, attribution, separate headline/excerpt/full-text/image permissions, redistribution permission, retention days, reviewer and review-due date. Any content permission grant requires a named reviewer and either a terms URL or documented review notes; `licensed` status also requires a license name. `unverified`, `restricted` and `blocked` sources cannot be granted content permissions. The public source directory exposes reviewed rights fields but not internal review notes.

Each configured source exposes an explicit rights record: acquisition method, permission status, license/terms URL, attribution, redistribution, excerpt, full-text and image permissions, retention limit and review timestamp. Unreviewed sources default to `permission_status: unverified` and all redistribution/content permissions false. Do not interpret a public RSS endpoint as permission to republish its content. Review publisher terms and record the actual permissions before enabling redistribution. The current registry defaults are intentionally conservative. The public API applies persisted source-policy checks: only permitted/licensed sources with explicit headline redistribution permission are delivered; excerpts and images require their separate permissions. Legal review remains a human operation and must be recorded through the protected source-policy endpoints.

## Publisher retry behavior

Publisher collection retries transient network failures, request timeouts, HTTP 408, 425, 429 and HTTP 5xx responses. HTTP 429 honors a valid `Retry-After` header when available; otherwise retries use capped exponential backoff with jitter. Permanent HTTP 4xx responses such as 401, 403 and 404, and parser/schema failures, are recorded without automatic retry.

## Per-source collection history

The active source-polling worker writes one structured `source_run_logs` record per source attempt. Records include elapsed time, attempts/retries, fetched and valid item counts, rejected and duplicate counts, inserted/updated/unchanged article counts, processing stage and safe error classification. Detailed records expire after `SOURCE_RUN_LOG_RETENTION_DAYS` (default three days); current source-health summaries remain separate and are not TTL-deleted.

## Active aggregation pipeline

The application uses one coordinated source-polling worker protected by a MongoDB lease. Each configured source is polled on its own interval (`SOURCE_POLL_INTERVAL_MS`, default five minutes) with bounded global and per-publisher-host concurrency. The worker normalizes and persists each successful source independently; one publisher failure does not cancel other sources. The application does not start the legacy cron job modules alongside this worker, because that would create a second collection path.

New and materially changed canonical article IDs are queued for incremental story processing after a short debounce. The worker also performs bounded startup recovery over recently ingested articles using a fixed 24-hour cutoff and stable keyset pages.

Story membership persistence remains append-only. Existing article members are not detached or replaced by the versioned delivery API or by this operational work.

A source attempt is logged separately from its current health snapshot. A successful empty publisher response is healthy and does not delete existing article or story records. A source failure is isolated from other publishers.

Canonical latest articles are written with MongoDB bulk upserts keyed by canonical article identity. Story clusters are incrementally persisted from the intelligence queue. Versioned feed handlers read persisted article and story records; request handlers do not scrape publishers.

## Date and delivery behavior

A missing or invalid publisher publication date remains `null`; it is not replaced with the collection time. First-seen time is tracked separately. Existing records are not bulk-rewritten to guess which historical dates were substituted by earlier code.

The versioned read API omits the full `content` field from article responses. It exposes publisher attribution, source URLs, metadata and permitted descriptions already stored in the database.

## Deployment checks

1. Configure MongoDB and runtime variables.
2. Configure `OPS_API_TOKEN` and keep it out of source control.
3. Run `npm test` in CI before deployment.
4. Confirm `/health/live` and `/health/ready` after startup.
5. Verify source health, source history and pipeline state through protected operations endpoints.
6. Run the read-only deployed delivery smoke test with `NEWS_API_BASE_URL`, `NEWS_API_KEY` (news/stories/sources scopes) and `OPS_API_TOKEN`: `npm run smoke:delivery`. Set `NEWS_WEBHOOK_API_KEY` (with `webhooks:manage`) to include webhook subscription access checks. The smoke test performs GET requests only and does not create or modify records.
6. Confirm the source-polling lease is active before treating collection as operational.

The existing article and story collections are retained. The changes described here do not perform destructive cleanup, cluster rebuilds or membership rewrites.
