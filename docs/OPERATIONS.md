# News Intelligence Pipeline Operations

## Runtime configuration

The application validates these environment variables at startup:

| Variable | Default | Purpose |
|---|---:|---|
| NODE_ENV | development | Runtime environment |
| PORT | 5000 | HTTP server port |
| MONGODB_URI | — | MongoDB connection URI |
| COLLECTION_CONCURRENCY | 8 | Maximum concurrent publisher adapters |
| CLUSTER_CANDIDATE_CONCURRENCY | 4 | Maximum concurrent MongoDB cluster candidate searches |
| COLLECTION_TIMEOUT_MS | 20000 | Per-attempt publisher timeout |
| COLLECTION_RETRY_ATTEMPTS | 1 | Retry count after a failed attempt |
| COLLECTION_RETRY_DELAY_MS | 500 | Base retry delay |
| SOURCE_POLL_INTERVAL_MS | 300000 | Per-source polling interval in milliseconds |
| INTELLIGENCE_DEBOUNCE_MS | 10000 | Delay for batching newly persisted article IDs before story processing |
| INTELLIGENCE_LOOKBACK_HOURS | 6 | Recent article lookback used by incremental story processing |
| INTELLIGENCE_ARTICLE_LIMIT | 1000 | Maximum article candidates loaded per intelligence batch |
| SOURCE_RUN_LOG_RETENTION_DAYS | 30 | Detailed per-source run log retention |
| OPS_API_TOKEN | — | Bearer token protecting operational endpoints |
| SOURCE_RUN_LOG_RETENTION_DAYS | 30 | Retention period for detailed per-source collection attempts |

Set a long, random OPS_API_TOKEN before exposing the operations routes. When it is not configured, the operations routes return 404 rather than exposing operational data.

## Operational endpoints

Source health responses include each source's configured display name, base publisher domain (`domain_url`), and one `source_category` from the supported category list. Legacy records are populated from the source registry.

Supported `source_category` values: `News`, `Politics`, `Local`, `Business & Finance`, `Sports`, `World`, `Africa`, `Games`, `Science & Health`, `Entertainment`, `Technology`, and `Lifestyle`.

In an API client's Bearer Token auth setting, enter only the token value; the client adds the `Bearer` prefix. A custom `Authorization` header may contain either `Bearer <OPS_API_TOKEN>` or the token value directly.

All endpoints below require the header `Authorization: Bearer <OPS_API_TOKEN>`.\n\n- `GET /api/operations/health/summary` — high-level status for configured sources, the latest pipeline run, and the scheduler lease. Unseen configured sources count as `unknown`; the endpoint does not assume they are healthy.\n- `GET /api/operations/health/pipeline` — latest ten persisted pipeline runs, the latest stage and outcome, elapsed time, and scheduler lease state.\n

- `GET /api/operations/sources` — paginated source health. Optional `status=healthy|degraded|failing|unknown`, `page`, and `limit`.
- `GET /api/operations/sources/failures` — paginated degraded and failing sources.
- `GET /api/operations/sources/history` — paginated source run history. Optional `sourceId` and `status=succeeded|partial|failed`.
- `GET /api/operations/sources/:sourceId` — current health and the latest ten collection attempts for one source.
- `GET /api/operations/collections` — paginated collection-run history. Optional `page`, `limit`, and `status`.
- `GET /api/operations/collections/:id` — source-by-source outcome details for one collection run.

## Publisher retry behavior

Publisher collection retries transient network failures, request timeouts, HTTP 429 responses and HTTP 5xx responses only. HTTP 429 honors a valid `Retry-After` header when available; otherwise retries use capped exponential backoff with jitter. Permanent HTTP 4xx responses such as 401, 403 and 404, and parser/schema failures, are recorded without an automatic retry. A successful empty feed remains a successful source run.

## Per-source collection history

The active source-polling worker writes one structured run record per source attempt, including elapsed time, attempts/retries, fetched and valid item counts, rejected and duplicate counts, inserted/updated/unchanged article counts, stage, and safe error classification. Detailed records expire after `SOURCE_RUN_LOG_RETENTION_DAYS` (default 30 days); current source-health summaries remain separate and are not TTL-deleted.

## Pipeline behavior

The active application runtime uses one coordinated source-polling worker protected by a MongoDB lease. Each configured source is polled on its own interval (`SOURCE_POLL_INTERVAL_MS`, default five minutes) with bounded global concurrency. The worker normalizes and persists each successful source independently; one publisher failure does not cancel other sources. The application does not start the legacy cron job modules alongside this worker, because doing so would create a second collection path.

New and materially changed canonical article IDs are queued for incremental story processing after a short debounce. The worker also performs bounded startup recovery over recently ingested articles using a fixed 24-hour cutoff and stable keyset pages. Story membership persistence is append-only: this pipeline does not detach or replace existing article members.

Every source attempt writes a retained `source_run_logs` record with fetch, validation, duplicate and persistence counts. Current source status is maintained separately in `source_health`. A successful empty publisher response is healthy and does not delete existing article or story records. A source failure is isolated from other publishers.

Canonical latest articles are written with MongoDB bulk upserts keyed by canonical article identity. Story clusters are incrementally persisted from the intelligence queue. Versioned feed handlers read persisted article and story records; request handlers do not scrape publishers.

## Deployment notes

1. Configure MongoDB and the runtime variables before starting the service.
2. Configure OPS_API_TOKEN and keep it out of source control.
3. Run `npm test` in CI before deployment.
4. Confirm `/health/live` and `/health/ready` after startup.
5. Verify source health and collection history using the protected operations endpoints.

The initial migration intentionally retains existing article and cluster records. It does not perform destructive cleanup or rewrite legacy records.
\n## Health status semantics\n\n- `healthy` — the latest persisted pipeline run completed and configured sources have recorded healthy status.\n- `degraded` — the latest pipeline run had source failures, source records are missing or unknown, or there is not enough persisted evidence to confirm health.\n- `failing` — the latest pipeline run failed or at least one configured source is failing.\n- `running` — the latest persisted pipeline run is currently in a pipeline stage.\n- `stalled` — a persisted run still reports `running` more than 45 minutes after its recorded start.\n- `unknown` — no persisted pipeline run is available.\n\nThe scheduler lease response exposes whether the lease is active and its timestamps; it deliberately does not expose the lease owner identifier. The existing public `/health/live` and `/health/ready` endpoints remain lightweight process and database checks and do not expose operational details.\n