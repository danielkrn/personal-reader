# Personal Reader operator handoff

## Current state and release gates

Tasks 1–7 are implemented locally on `feat/initial-reader`: the private Worker/D1/R2 app, Telegram capture, laptop processor, recovery scripts, source archive for over-limit downloads, daily backup scheduler, and optional analyses. Factual assessment remains disabled pending live evidence-quality review. No owner Cloudflare account, Access configuration, Telegram delivery, hosted backup/restore, or model credentials were exercised; local dry-run is not deployment evidence.

Independent GPT-6.1 Sol Ultra review cleared the local preservation contracts at application commit `8f6904151824fb4d90d2fd61253ceb629f7c1c23`, after GPT-6 Luna High implementation and fixes. The committed app passed 155 full tests, 26 focused UI tests, build and script type checks. Later handoff-only documentation changes do not alter that application code. Keep this requested checkout and its feature branch.

The private remote is [danielkrn/personal-reader](https://github.com/danielkrn/personal-reader). Publication uses the connected GitHub service because shell DNS prevents normal Git push. Remote `main` contains a source snapshot whose tree is checked against the local committed tree; it does not reproduce the original development commit graph. Complete original history and review notes remain in this checkout and the saved Git bundle. A future normal Git connection can publish that history as a separate branch; do not overwrite remote `main` blindly.

The Telegram inbox bot [@danielkrn_reader_bot](https://t.me/danielkrn_reader_bot) was created through the owner's desktop Telegram. Its token stays in BotFather; it has not been committed or configured in the hosting service. The new bot chat is open, but no hosted webhook or live capture test is connected yet.

One nonblocking historical-format link-rendering edge remains: an unscoped label-only list link can be misplaced when its label appears twice in one item and once in another. New captures have verified ranges; original historical documents and destinations survive backup/restore. See decision 20 in [rulings.md](rulings.md) for the accepted limit. This is separate from the still-unrun hosted, device and model release checks below.

Repeated exact submitted URLs that produce fetched article bodies share one stable article identity and append immutable captures/revisions. Distinct query strings and supplied posts stay separate. Send a URL normally to fetch the article; a short accompanying note remains in its original Telegram capture, available from the article footer's “Download original capture” link. Forward a post or prefix an unforwarded post with onward links using `/post ` to save its remaining text as supplied content. The directive is removed from the reading text while the complete Telegram update is retained. Capture history, images and article preferences remain recoverable; an unchanged block anchor carries its reading position to the new revision, while changed block content leaves the old position revision-scoped.

See [rulings.md](rulings.md) for ordered decisions, rationale, costs if wrong, and validation state. See `.superpowers/sdd/initial-reader/task-7-report.md` for exact implementation and test evidence.

## Owner setup checklist

1. Configure the real D1 ID in `wrangler.jsonc`; keep R2 bucket `personal-reader-files` private and binding `ARTICLE_FILES`. Apply every migration from `0001.sql` through `0008_capture_source_archive.sql`.
2. On every supported hostname, configure the Access applications described below. Set Worker vars `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` (the owner application's audience) and `ACCESS_ALLOWED_EMAIL`; these are placeholders until configured. Access runs before the Worker, so its narrow path exceptions must be configured at Cloudflare too. The Worker cannot exempt a request already stopped by upstream sign-in.
3. Set Worker secrets `PROCESSOR_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_BOT_TOKEN`; set comma-separated numeric `TELEGRAM_ALLOWED_SENDERS`. Telegram forwards identify the sender with `from.id`; channel posts use `chat.id`. Only set the Telegram webhook after its secret and sender gate are tested.
4. On the laptop, set `READER_PROCESSOR_URL` and `READER_PROCESSOR_TOKEN` matching the Worker URL and `PROCESSOR_TOKEN`; run `npm run processor`. Test a valid processor bearer and rejection of a missing/invalid bearer. Keep secrets out of the model child.
5. Keep fact checks off until live comparison/manual evidence review passes. When enabled, Worker vars `READER_FACT_CHECK_ENABLED=true` and `READER_FACT_CHECK_MODEL` must match laptop env vars of the same names, with laptop `OPENAI_API_KEY`. Missing Worker settings disable new checks; a processor mismatch pauses only the fact-check stage. Capture continues. A queued job retains its frozen model/prompt: align and restart the processor, or explicitly request a new check under the changed Worker policy. Cleanup remains separately disabled unless explicitly configured.
6. For daily local backups while the processor runs, set `READER_BACKUP_DIRECTORY` and `READER_BACKUP_ACCOUNT_ID` (or `CLOUDFLARE_ACCOUNT_ID`) in the supervisor environment and authenticate Wrangler for that account. Backups use a dated directory, have a 30-minute attempt bound and six-hour failure retry delay. The local destination provides a copy independent of hosted D1/R2 storage.

After provisioning resources and replacing the placeholders, run `npx wrangler d1 migrations apply personal-reader --remote`, then `npm run deploy`. Deployment builds the app but does not apply migrations or register the Telegram webhook. These are owner-run setup commands; they have not been run against a live account here.

## Access applications and smoke checks

Use one owner Access application covering every enabled production or alternate hostname, with its audience matching the Worker's single `ACCESS_AUD`. Disable unused deployment hostnames. Set the owner policy to allow only the owner's exact email. For each enabled hostname add the two more-specific applications below with **Bypass / Include / Everyone**; their own Worker checks remain mandatory. Do not add a bypass for `/api/*`.

| Access application | Cloudflare policy | Worker check and live rehearsal |
| --- | --- | --- |
| Entire reader hostname | Allow only owner | Owner UI, ordinary API and private images succeed; anonymous requests fail. |
| Same hostname `/api/telegram` | Bypass / Include / Everyone | Exact POST with valid Telegram secret and allowed sender succeeds without browser sign-in; missing secret, wrong sender and other methods fail. |
| Same hostname `/api/processor/*` | Bypass / Include / Everyone | Valid processor bearer reaches only its machine routes; missing or invalid bearer fails without redirecting to sign-in. |

Cloudflare documents [path-specific application precedence](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/) and [a narrow public-endpoint bypass](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/common-policies/). Bypass removes Cloudflare Access enforcement for those paths; it does not replace the Worker's route authentication. Service Auth is a different setup and is not configured by the current processor client.

Rehearse all three boundaries on each enabled hostname. Confirm that an unrelated ordinary article API route remains owner-only, R2 public access is disabled, and missing Worker fact settings or mismatched laptop model settings do not start factual processing. These infrastructure checks remain unrun.

## Backup and restore

- Manual backup: `npm run backup -- <directory>`. Requires Wrangler credentials with D1 export and R2 read access plus `READER_BACKUP_ACCOUNT_ID` or `CLOUDFLARE_ACCOUNT_ID`. It exports six ordinary D1 tables, follows every referenced capture archive member, preserves required R2 image MIME metadata, verifies hashes, and publishes the manifest only after completion.
- Restore: choose the owner account and an isolated bucket and database, which may differ from the backup source. The manifest retains source account/bucket provenance while `READER_RESTORE_ACCOUNT_ID`, `READER_RESTORE_BUCKET`, and `READER_RESTORE_DATABASE_ID` select the destination. Apply migrations 0001–0008 to the target first; set those variables plus `CLOUDFLARE_API_TOKEN` and matching `CLOUDFLARE_ACCOUNT_ID`; run `npm run restore -- <backup-directory>`. The temporary Wrangler config uses the explicit destination account/bucket and does not require the checkout's source D1 ID. Restore verifies the complete records and schema constraints, relationships, all files and hashes before writes; it requires empty ordinary tables and absent destination object keys. It refuses to overwrite existing objects. Do not point it at the source bucket. If interrupted after writes begin, preserve the backup and choose a fresh target for retry; the nonempty-target checks intentionally refuse to merge a partial restore.
- Restore uses bound per-row D1 inserts, stages circular current-version pointers, restores objects with MIME metadata, then rebuilds FTS. Backups preserve referenced archive members, not unreferenced R2 orphans; objects missing at backup time cannot be recovered. Restore needs Node.js 24.14.0+ for the restricted SQLite authorizer and fails closed when unavailable.
- Wrangler's generic 404 cannot by itself prove a key is absent; the restore preflights the explicitly selected account/bucket and fails closed on auth, network, and unexpected errors. Rehearse against an isolated owner-configured target before release.

## Local verification

Local tests exercise the exporter dialect, mocked backup/restore transports, image retrieval through the real reader endpoint, invalid backups with zero writes, conflicting object refusal, a >45 MiB table, and process-tree timeout/abort cleanup. They do not establish hosted Cloudflare, Access, Telegram, phone, or live model behavior. Before release, record a real isolated backup/restore, owner/anonymous/alternate-host Access, Telegram user and channel cases, laptop stop/restart and phone retrieval, and live fact-check quality review.

### Final preservation repair verification · 30 November 2026

- `npm test` — passed, **21 files / 155 tests**.
- `npm run test:ui -- tests/ui/reader.spec.ts` — passed, **1 file / 26 tests**. These are JSDOM interaction and DOM-contract checks, not rendered or mobile-geometry proof.
- `npm run build` — passed (`tsc --noEmit`; Vite production bundle generated with 32 modules).
- `./node_modules/.bin/tsc --noEmit --strict --skipLibCheck --target ES2022 --module ESNext --moduleResolution Bundler --allowImportingTsExtensions --types node scripts/*.ts src/processor/daily-backup.ts` — passed.
- `git diff --check` — passed.
- `npx wrangler deploy --dry-run --outdir /tmp/reader-worker-dryrun-final` — **exit 0**, with the expected bindings and bundle output; Wrangler also reported it could not write its user log under `~/Library/Preferences/.wrangler` (EPERM) and warned that no environment target was selected. This is not a deployment or hosted-resource check.

The focused regressions cover all final review findings, including HTTP-200 login fallback through capture, publication, backup and isolated restore; unavailable plus stored images; exact-link history and concurrent publication; repeated heading/list link occurrences; repeated failed-position retries; current-query/archive refreshes after delayed mutations; and legacy list-document recovery. Normal URL saves retain accompanying notes in the original capture; forward a post or use `/post ` for supplied content with onward links. The article footer links to the owner-gated original capture. JSDOM does not verify cold-image decode, native scroll restoration or device layout. Hosted Access, Telegram, Cloudflare D1/R2, actual backup recovery on an owner target, phone checks, and live model quality remain unrun release gates.

### Interactive local development launcher · 30 November 2026

`npm run local` now builds the app, applies migrations to Wrangler's persistent local D1/R2 state under ignored `.reader-data/`, starts a separate loopback-only Worker entry and the real serial capture processor, then posts two deterministic synthetic `/post` samples through the Telegram intake route. The separate Worker entry has no production effect: `src/api/index.ts` still defaults to the fail-closed Cloudflare Access authorizer. Random local webhook/processor secrets and explicit Wrangler env input are kept under `.reader-data/`; model analysis and cloud backup inputs are omitted from the processor environment. Use `npm run local:capture -- <URL>` or `npm run local:capture -- '/post supplied text'` while it runs.

`npm run build` passed after adding the launcher. Local Worker/migration runtime verification could not complete in this managed environment: Wrangler local migrations fail with `listen EPERM` on `127.0.0.1`, before applying migrations. No long-running server was started here. An owner Terminal attempt then exposed Wrangler's pinned Workerd date limit: `2026-11-30` was newer than its supported `2026-06-10`. Both Worker configs and the temporary operator-config fallback now use `2026-06-10`. A no-socket probe with the installed Workerd accepted this date and a `Request`/`Response.json` Worker script; the complete local server and migrations still need an owner Terminal rerun. Use Ctrl-C to stop both local processes. This local workflow is development-only and does not verify hosted Access, Cloudflare, Telegram delivery, model analysis or device layout.

GPT-6 Luna High implemented the local setup and tests; independent GPT-6.1 Sol Ultra review cleared the final changes. The four new in-process integration tests exercise the local route boundary, unchanged production authorization, real SQLite migrations and capture publication, duplicate delivery, exact supplied text/URL preservation, and persisted article preferences. Both local CLI scripts passed `node --check`.

Final full validation: `npm test -- --maxWorkers=1` passed **22 files / 159 tests**, including all **26 UI tests**. Earlier parallel runs exposed a JSDOM animation-frame timing race; the test harness now uses a cancellable microtask frame without changing application code or assertions. A later parallel run hit the existing five-second timeouts in the large backup/restore and Wrangler help tests; the serial run passed both. Browser and actual local D1/R2 restart checks still await the owner-started server.
