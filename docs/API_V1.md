# Version 1 News Delivery API

The versioned read API serves persisted article and story records. It does not scrape publishers during an HTTP request. Collection remains the responsibility of the coordinated background worker.

Base path: `/api/v1`

## News

| Method | Endpoint | Description |
|---|---|---|
| GET | `/news/latest` | Latest persisted articles |
| GET | `/news/search?q=oil` | Search title, description, meta description and publisher name |
| GET | `/news/category/:category` | Articles matching a stored category, source tag or source category |
| GET | `/news/source/:sourceId` | Articles from one publisher/source ID |
| GET | `/news/:articleId` | One canonical article by stable article ID |
| GET | `/news/:articleId/related` | Other articles already assigned to the same persisted story |

List endpoints accept `page` (default 1), `limit` (default 20, maximum 100), `from` and `to` (ISO 8601 publication-date bounds). Search additionally requires `q` with 2–200 characters. Query text is treated literally, not as a regular expression.

## Stories

| Method | Endpoint | Description |
|---|---|---|
| GET | `/stories` | Persisted event-level story clusters |
| GET | `/stories/:storyId` | One story by cluster ID or Mongo document ID |
| GET | `/stories/:storyId/articles` | Articles already assigned to the story |
| GET | `/stories/:storyId/timeline` | Chronological article publication timeline |
| GET | `/stories/:storyId/sources` | Distinct publishers represented in the story |

Story lists accept `page`, `limit`, `q`, `category` and `source`. The story articles, timeline and sources subresources also accept `page` and `limit` (default 20, maximum 100). Story reads expose existing persisted cluster membership; the API does not recalculate or mutate it.

## Sources and version

- `GET /sources` — configured source metadata and persisted rights/permission status, without private feed credentials. Unreviewed source rights are reported as `unverified`.
- `GET /version` — API/service version.

## Response and errors

Successful list responses use `data` and `meta` with request ID, generation time, pagination, total and `hasMore`. Resource responses use `data` and `meta`.

Errors use `error.code`, `error.message` and `error.requestId`. Invalid pagination/date/search inputs return HTTP 400; missing resources return 404; unexpected database errors return a generic 500 response without stack traces or database details.

## Authentication and quotas

Send `x-api-key: tn_live_...` on versioned read requests. Keys are scoped to news, story and source reads and have configurable per-minute, daily and monthly limits. Invalid or revoked keys return 401, insufficient scopes return 403, and exhausted quotas return 429 with `Retry-After`. In production, API-key authentication is required by default. Health and version endpoints remain public and minimal.

## Caching

Read endpoints return a short public HTTP cache lifetime of 30 seconds with up to 60 seconds of stale-while-revalidate. Cache keys are the full request URLs, so query filters and pagination remain isolated. Health and version responses are not cached. This is an HTTP cache policy, not a claim that a shared Redis cache has been implemented.

## Delivery boundaries

This first version intentionally serves the persisted canonical `Latest` article collection and persisted `News` story clusters. It does not claim that missing model fields (for example event-country, language, topic IDs, audience scores or source licensing status) are available. Those require the later enrichment and ranking phases. It also does not add public API-key management or webhooks; those remain a separately secured platform milestone.

## Examples

```sh
curl "http://localhost:5000/api/v1/news/latest?limit=20"
curl "http://localhost:5000/api/v1/news/search?q=oil&from=2026-12-01T00:00:00Z"
curl "http://localhost:5000/api/v1/stories?limit=20"
curl "http://localhost:5000/api/v1/sources"
```
