# Personal Reader API

The API uses the same private Worker, database, file store and processing pipeline as the reader. Base URL in local mode: `http://127.0.0.1:8787`. All payloads and responses are JSON, except successful category deletion (204).

## Access

Local requests must use exactly `127.0.0.1:8787`. Every mutation requires `Origin: http://127.0.0.1:8787`; JSON mutations also require `Content-Type: application/json`. The existing local boundary rejects other hosts and origins, including `localhost`.

Hosted requests require the existing owner's verified Cloudflare Access assertion. Use an owner-authenticated Access session/client so Cloudflare supplies `Cf-Access-Jwt-Assertion`, and send `Origin` matching the hosted base URL on mutations. An identity/email header alone is insufficient. Neither the Telegram secret nor the processor bearer token grants article/category API access. Keep the existing Access application in front of these routes; do not add a bypass for them. No CORS access is enabled.

## Routes

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/api/articles` | Queue an article URL; alias: `/api/captures` |
| GET | `/api/captures/:captureId` | Read submission state and resulting article ID/URL |
| GET | `/api/captures/status` | Read the latest 50 unpublished queued/processing/failed captures |
| GET | `/api/articles` | List stored articles; supports `q` and `includeArchived=true` |
| GET | `/api/articles/:articleId` | Read stored article and current immutable source revision |
| PATCH | `/api/articles/:articleId` | Update article preferences and organization |
| DELETE | `/api/articles/:articleId` | Permanently delete article and its exclusively owned content/history/files |
| GET | `/api/categories` | List categories |
| POST | `/api/categories` | Create category; exact existing name returns its existing ID |
| GET | `/api/categories/:categoryId` | Read category |
| PATCH | `/api/categories/:categoryId` | Rename category, retaining ID and article assignments |
| DELETE | `/api/categories/:categoryId` | Delete category and clear its article assignments; articles remain stored |

## Submit an article

```sh
curl --fail-with-body http://127.0.0.1:8787/api/articles \
  -H 'Origin: http://127.0.0.1:8787' \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: my-import-item-001' \
  --data '{"url":"https://example.com/article?edition=1"}'
```

Request body accepts only `url`: an HTTP(S) URL of at most 8192 characters, with no embedded credentials or whitespace. The exact submitted URL, including query and fragment, is retained. Body limit: 16 KiB. Source retrieval runs later through the existing processor's public-address, redirect, size and timeout checks. This endpoint accepts URLs; supplied text/images continue through the existing Telegram intake.

New submissions return **202 Accepted**, a `Location: /api/captures/<captureId>` header and:

```json
{
  "ok": true,
  "duplicate": false,
  "captureId": "api-…",
  "jobId": "api-…-capture",
  "submittedUrl": "https://example.com/article?edition=1",
  "capturedAt": "2026-12-01T12:00:00.000Z",
  "status": "queued",
  "errorCode": null,
  "articleId": null,
  "articleUrl": null
}
```

The response acknowledges durable queue storage, not completed extraction. The existing laptop processor handles retrieval, extraction, publication and configured cleanup. It may wait while the laptop sleeps. No Telegram bot credentials, fake Telegram update or notification are needed.

`Idempotency-Key` is optional: 1–128 printable ASCII characters without spaces. Retrying the same key and exact URL returns **200** with `duplicate: true` and the current submission state, without adding work. Reusing the key with a different URL returns **409**. Keys remain reserved for deleted submissions; use a new key to save again intentionally. Without a key, every request creates a new capture, and normal publication rules decide article/revision identity: repeated exact fetched URLs share article identity; distinct query strings remain separate.

Poll the response's `Location`:

```sh
curl --fail-with-body http://127.0.0.1:8787/api/captures/CAPTURE_ID
```

Statuses are `queued`, `processing`, `ready`, `incomplete` or `failed`. `articleId` and `articleUrl` become available after publication. This status describes capture/extraction; subsequent cleanup can still be queued. Read `/api/articles/:articleId` for article and analysis state. `incomplete` can have a readable article; `failed` includes an `errorCode` when available. `/api/captures/status` excludes published work. After permanent deletion, the submission's per-ID status is unavailable (404).

## Categories and article preferences

```sh
curl --fail-with-body http://127.0.0.1:8787/api/categories \
  -H 'Origin: http://127.0.0.1:8787' \
  -H 'Content-Type: application/json' \
  --data '{"name":"Research"}'

curl --fail-with-body -X PATCH http://127.0.0.1:8787/api/categories/CATEGORY_ID \
  -H 'Origin: http://127.0.0.1:8787' \
  -H 'Content-Type: application/json' \
  --data '{"name":"Learning"}'

curl --fail-with-body -X PATCH http://127.0.0.1:8787/api/articles/ARTICLE_ID \
  -H 'Origin: http://127.0.0.1:8787' \
  -H 'Content-Type: application/json' \
  --data '{"categoryId":"CATEGORY_ID","topics":["AI","Product"],"bookmarked":true}'
```

Category responses are `{ "id": "category-…", "name": "Research" }`. Names are trimmed, nonempty, single-line and at most 80 UTF-16 code units. Exact duplicate names reuse the existing category on creation; renaming to another category's name returns **409**. Case-sensitive matching follows the existing taxonomy. Rename bodies accept only `name`.

Assign categories after a submission publishes and returns an article ID. Article PATCH accepts only `archived`, `bookmarked`, `assessmentsVisible`, `categoryId` (existing category ID or null), `topics`, `manualOrder` and `readingPosition`. Unknown category IDs return **400**. These changes do not replace source titles, bodies, URLs, versions or analysis. This is the project's deliberate immutable-source contract; use a new capture for a new source revision.

Deleting a category returns **204 No Content** and leaves its articles uncategorized. Unknown category/article/capture IDs return **404**. Article deletion is permanent and should be invoked only after explicit owner confirmation; its guarded existing workflow removes exclusively owned files and history, preserves shared resources, and blocks stale workers from recreating deleted content. An incomplete article deletion returns **503** and can be retried.

## Errors

Errors use `{ "error": "description" }` with an HTTP status: **400** invalid input/JSON; **401** unauthenticated hosted request; **403** rejected origin/host/owner; **404** missing entry; **409** idempotency/rename conflict; **413** oversized submission; **415** wrong submission/rename content type; **503** missing private-access configuration or unavailable storage. A failed atomic enqueue leaves no orphaned capture. Retry a transient submission failure with the same idempotency key.
