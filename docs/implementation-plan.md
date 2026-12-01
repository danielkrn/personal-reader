# Personal Reader Implementation Plan

> **Execution routing:** Implementation, tests and code fixes use GPT-6 Luna High. Milestone reviews use GPT-6.1 Sol Ultra. The coordinating agent manages briefs and documentation, not application code. GPT-6.1 Terra is the agreed escalation option for a blocked implementation task.

> **For agentic workers:** Use superpowers:executing-plans or superpowers:subagent-driven-development to implement the checked tasks. This document specifies future work; no application or hosted resources have been created by writing it.

**Goal:** Build a private mobile-first reader that captures links/posts, preserves their exact content and original URLs, and presents an organized reading experience with reversible cleanup and optional assessments.

**Architecture:** One hosted application receives Telegram submissions and serves the reader. Its database is also the durable job queue. One serial laptop process fetches/extracts content and invokes a fresh controlled analysis request/process for each article revision and processing stage; results return through a narrow authenticated API.

**Tech stack:** TypeScript; React/Vite; one Cloudflare Worker with static assets and HTTP routes; D1/SQLite with FTS5; private R2 object storage; Node laptop processor; Mozilla Readability plus a script-disabled DOM parser; Zod, Vitest and Playwright. Pin supported versions and a lockfile during setup. Cloudflare is the recommended deployment target, not a previously selected user requirement.

**Spec:** [Personal-Reader-Plan.md](https://chatgpt.com/library?file_id=libfile_fde3_f-f509de1c0d3c8191b03dd469cc815d08_b1f9d4bf9d348191876cfbd6a126807a&account_id=personal), plus the approved mobile wireframes in this conversation. The existing local reference is `personal-reader-wireframes.html`; its review tabs and sample articles are not product UI or production content.

## Global constraints

- One **Articles** list. No backlog or in-progress view. Archived articles are excluded by default; **Show archived** includes them. Support archive/unarchive, bookmarks and manual ordering.
- Native continuous article scrolling, no pagination or scroll override; reading controls in the header; source metadata at the end. Retain reading position without adding a progress view.
- Preserve source wording, typos, links, captions and image associations. Store the original submitted URL separately from any canonical URL. Missing author/publication date remains unknown.
- Reuse a clear useful source title. During cleanup, choose a concise title when the source title is missing, too long, clickbait or contaminated with promotion/social controls. Preserve the immutable source title and store the reading title in the accepted revision-scoped analysis; show it consistently in Articles, Reading and search.
- Hide filler only when it adds no value. Retain useful storytelling and useful onward references. Keep uncertain passages visible. Cleanup is reversible.
- **Hide assessments / Show assessments** is an article preference, remembered across visits/devices. It controls promotional panels and factual annotations together, without deleting either.
- No application registration/account system. Private hosted access may use an infrastructure sign-in gate. New captures may wait for the laptop; saved articles remain available independently.
- Start with one repository, one hosted deployment, one database, one bucket and one local process. No Redis, vector database, message broker, long-lived article chat, SSR or autonomous multi-agent runtime.

## Decisions and alternatives

| Decision | Recommendation | Alternative / reason |
|---|---|---|
| Hosting | Standalone Worker/D1/R2 application | A small Node server with SQLite is portable but adds server maintenance. Sites can host the reader, but is unnecessary for this implementation. |
| Model connection | Guarded local Codex CLI or explicitly selected stateless Responses API adapter | The installed CLI remains closed until its effective tool/context isolation can be verified. API billing/model selection requires owner configuration; no automatic fallback. Both use the same immutable input/output contract. |
| Article context | Fresh run per article revision and stage | A shared ChatGPT conversation accumulates unrelated context. A persistent thread per article adds state management without helping this extraction workflow. |
| Processing | Serial, database-backed jobs | Add concurrency only after reliability is established; do not introduce a queue service for personal volume. |

## Context separation: the central contract

**The database stores article memory. ChatGPT/Codex conversations do not.** The development conversation/project is for code and decisions; it is never the production article-processing channel.

| Context layer | Included | Excluded |
|---|---|---|
| Shared trusted policy | Versioned cleanup instructions, output schema, user-defined category names and explicit reading preferences | Previous article bodies, summaries, assessments, inferred personal memories or copied development-chat history |
| Per-run input | One article/revision, exact immutable blocks, that article’s metadata and selected images | Other articles, the rest of the archive, credentials, unrelated files and connected apps |
| Assessment run | Exact claims plus sufficient same-article context and retrieved evidence | Cleanup conversation history, unsupported conclusions or claims from another article |
| Durable application state | Captures, versions, validated outputs, user choices and provenance | A conversation transcript used as the source of truth |

### Codex execution

1. The supervisor creates a new job directory outside the development checkout. Each cleanup call starts a new `codex exec`; never use `resume`, `fork` or `--last` for article processing.
2. Use a dedicated reader `CODEX_HOME`, authenticated once through the supported login flow. Do not copy credentials into job directories. The developer’s normal Codex home/configuration is not the worker profile.
3. Invoke with `--no-daemon`, `--ephemeral`, `--ignore-user-config`, `--sandbox read-only`, `--skip-git-repo-check`, `--cd`, `--model` and `--output-schema`; supply policy/data via stdin. Node uses an argument array and `shell:false`, not interpolated shell commands.
4. Pass the controlled configuration as explicit overrides: memory injection/generation off (`memories.use_memories=false`, `memories.generate_memories=false`, `features.memories=false`); shell, apps, hooks and subagents off; `web_search="disabled"` for cleanup. Disable filesystem image browsing; attach only validated current-article images directly when required. Set `project_doc_max_bytes=0` and verify no AGENTS instructions or skills are injected. Retain applicable platform security rules; never bypass approvals/sandboxing.
5. Before real content, verify the effective configuration, input assembly and tool surface on the installed CLI version. If required restrictions cannot be enforced, fail the processor’s preflight and report the unsupported capability; do not silently run with broader context/tools.
6. `--ephemeral` prevents local session-file persistence; it is not a provider-retention promise. A fresh process/directory and a read-only sandbox are not an OS boundary preventing every possible file read. Isolation relies on controlled inputs, no unrelated read-capable tools, and validation; do not claim otherwise.

Each result carries `articleId`, `revisionId`, `stage`, `inputHash`, `promptVersion`, `model` and `runId`. The supervisor validates the complete envelope. Retries start fresh from stored inputs, rather than appending failures to a conversation. Record hashes, versions, duration and usage where available; do not log credentials or entire article bodies by default.

With the future API adapter, make a new Responses request per run, omit `previous_response_id` and conversation linkage, and attach only the approved input packet. Do not connect a shared article file store or retrieval index to these requests. Provider retention and conversational context are separate concerns; a fresh request is not a zero-retention promise.

For large articles, split deterministically at block boundaries before a context limit is reached. Keep stable block IDs and limited same-article neighboring context; only the assigned blocks may receive edits. Merge validated decisions by ID. Never summarize, truncate or rewrite the source to make it fit. If overlapping chunks disagree about hiding text, keep it visible. Reprocessing creates a new analysis run; only refetching/replacing source content creates a new content revision.

**Model selection:** benchmark `gpt-6-luna` first if available to this account, against representative captures and a stronger reference model. Selection follows extraction/classification accuracy and usage, not model size alone. The CLI runs on the laptop; inference ordinarily runs on OpenAI’s servers. Do not automate the ChatGPT desktop UI. Separate ordinary chats can still inherit personalization, so they are not a substitute for this controlled runtime.

## Data, content and access boundaries

Use six ordinary tables plus derived FTS: `articles` (current revision and user preferences), `article_versions` (immutable document/metadata/object keys), `captures` (Telegram update/message, submitted URL, captured time), `jobs` (stage/lease/retry/provenance), `categories` (manual taxonomy), and append-only `analysis_runs` (validated results linked to a source revision and stage). Store topics as article JSON initially. Store original captures, documents and images in R2. Link each source revision to its originating capture.

The typed document contains ordered paragraph/heading/list/quote/code/image blocks, immutable text and image-caption links. The model returns block decisions or **block ID + exact quote**, not replacement prose or numeric offsets. Code accepts a quoted span only when it matches unambiguously; otherwise retain the text. Escape rendered text and allowlist formatting/link schemes. Never execute captured HTML or load third-party trackers. Store raw HTML as inert downloadable data, never as an executable same-origin page.

Source versions remain immutable; append-only analysis runs store cleanup/fact-check outputs and provenance for a revision. Reprocessing creates a new analysis row without modifying the source revision. Assessments are revision-scoped; archive/bookmark/category overrides/topics/assessment visibility/manual order are article-scoped. Publishing new analysis must not overwrite user choices. Search indexes full original extracted text plus title/metadata, including passages hidden for reading; filter archived items before returning results.

| Route boundary | Authorization |
|---|---|
| UI, ordinary article API, stored images | Infrastructure gate restricted to the owner; validate the supported Access assertion rather than assuming `ctx.access` exists |
| `POST /api/telegram` only | Exempt from browser sign-in; validate Telegram secret header and allowed sender/channel before accepting content |
| `/api/processor/*` | Machine service credentials; only claim, read assigned input, upload assets, heartbeat and complete/fail |

Protect alternate deployment hostnames too. Keep R2 private. Secrets live in deployment settings or the supervisor’s local configuration, never in browser bundles or model inputs. The public webhook exemption does not cover other `/api` routes. Browser mutations require same-origin checks.

Jobs have `queued/processing/ready/incomplete/failed` presentation states. Poll every 30 seconds while awake and process one job at a time. Claim atomically with a random lease token, a 10-minute lease and a 30-second heartbeat. Expired leases are recoverable. Allow three attempts for transient failures, with 30-second and 120-second backoff; honor longer server retry delays. Authentication/configuration failures pause the processor visibly. Completion must match the current lease, revision and input hash. Publication is idempotent; model execution is not promised exactly once.

Track article availability separately from cleanup/fact-check job status: a safely extracted body stays readable when analysis fails. The lease completion path cannot replace article-scoped user preferences.

Deduplicate Telegram delivery by `update_id`. Repeated URLs retain capture history; preserve query-dependent URLs and do not merge articles just because a site supplies the same canonical URL. Keep original forwarded text/media references even if fetching a link fails. A missing body is incomplete, not a fabricated ready article.

## Implementation map

All application paths below are relative to a future `personal-reader/` repository. No framework scaffolding is needed while reviewing this plan.

| Files | Responsibility |
|---|---|
| `src/shared/contracts.ts`, `document.ts`, `analysis.ts` | Zod schemas, immutable blocks, job/result envelopes and quote validation |
| `src/api/index.ts`, `articles.ts`, `jobs.ts`, `telegram.ts`, `access.ts` | HTTP routes, SQL persistence, ingestion, leases and access checks |
| `src/processor/main.ts`, `fetch.ts`, `extract.ts`, `context.ts`, `codex.ts` | Serial supervisor, bounded fetching/extraction, isolated context and model adapter |
| `src/web/App.tsx`, `Articles.tsx`, `Reader.tsx`, `styles.css` | Approved responsive interface and persisted reading controls |
| `prompts/cleanup.md`, `prompts/fact-check.md`, `prompts/reader-config.json` | Versioned trusted instructions and explicit worker settings |
| `migrations/0001.sql`, `tests/fixtures/`, `scripts/backup.ts`, `restore.ts` | Schema, representative inputs and recovery |
| `AGENTS.md`, `docs/product-spec.md`, `docs/decisions.md`, `docs/handoff.md` | Durable development context, decisions and current verified state |

## Review focus

1. Laptop sleeps after claiming work: lease recovery and duplicate completion do not lose or duplicate articles (Task 2).
2. Authenticated/private/social sources: missing text or media remains visibly incomplete and accepts a supplied capture (Task 3).
3. Emoji, repeated quotations and meaningful storytelling: hiding never corrupts text or discards uncertain context (Tasks 3–4).
4. Article A contains hostile instructions or private canary text: neither context nor side effects reach B (Task 4).
5. Reprocessing races with archive/category/visibility changes, or a backup is restored: user choices and source provenance survive (Tasks 5 and 7).


**Implementation ruling, 30 November 2026:** Installed Codex CLI isolation remains unverified (`tool_surface_unverified`, `exec_context_equivalence_unverified`), so capture-only processing stays available and that cleanup backend stays closed. An optional, explicitly configured Responses API adapter uses fresh requests, `tools:[]`, `tool_choice:"none"`, `store:false` and no conversation/previous-response linkage. Live comparison on at least20 captures and manual storytelling review remain release gates; fixture smoke tests are not model accuracy measurements. This preserves the original OpenAI-powered-reader goal without weakening the Codex restrictions below.

## Task 1 — Private shell and persistence

**Files:** `package.json`, `wrangler.jsonc`, `migrations/0001.sql`, `src/shared/contracts.ts`, `src/api/{index,articles,access}.ts`, `src/web/{App,Articles,Reader}.tsx`, `src/web/styles.css`; tests `tests/api/articles.test.ts`, `tests/api/access.test.ts`.

**Interfaces:** `GET /api/articles` returns `ArticleSummary[]` with archive filtering; `GET /api/articles/:id` returns `ArticleDetail`; `PATCH /api/articles/:id` accepts only `ArticlePreferencesPatch`.

- [ ] Add failing API tests: an anonymous request cannot read article data; default list excludes archived; `includeArchived=true` includes both; user patches cannot replace source text.
- [ ] Create the repository, document the approved spec, pin dependencies and implement the schema/API/private application shell. Seed fixtures only in development.
- [ ] Run `npm run test -- tests/api/articles.test.ts tests/api/access.test.ts` and `npm run build`; all pass. Verify UI and API are protected in the deployed access configuration before real content. Commit this milestone.

## Task 2 — Durable Telegram capture and restart-safe queue

**Files:** `src/api/{telegram,jobs}.ts`, `src/processor/main.ts`; tests `tests/api/telegram.test.ts`, `tests/api/jobs.test.ts`.

**Interfaces:** `POST /api/telegram`; `POST /api/processor/claim -> JobLease|null`; `POST /api/processor/jobs/:id/heartbeat|complete|fail` consumes a matching lease token.

- [ ] Add failing tests: duplicate delivery creates one capture; rejected secret/sender persists nothing; expired lease can be reclaimed; stale/duplicate completion does not publish twice; a newer revision rejects an old result.
- [ ] Persist capture and job before acknowledging Telegram. Implement atomic claim, heartbeat, idempotent publication and bounded retries. Fetch Telegram media through a server-side proxy restricted to file IDs belonging to the leased capture; never pass the bot token to Codex.
- [ ] Run `npm run test -- tests/api/telegram.test.ts tests/api/jobs.test.ts`; simulate processor termination/restart and a long offline period with queued submissions. Commit.

## Task 3 — Verbatim extraction and source preservation

**Files:** `src/processor/{fetch,extract}.ts`, `src/shared/document.ts`; tests `tests/processor/extract.test.ts` and extraction fixtures.

**Interfaces:** `fetchSource(url:string):Promise<SourceCapture>`; `extractDocument(capture:SourceCapture):ArticleDocument`. Store document hashes and original/canonical URLs without rewriting source text.

- [ ] Add failing fixtures for a normal article, Telegram text, blocked LinkedIn page, image-caption pair, non-Latin/emoji text and repeated quoted text. Assert exact block strings and associations, unknown metadata, and honest incomplete status.
- [ ] Implement HTTP extraction without scripts/resource execution. Fetch only public HTTP(S) destinations, recheck redirects, reject private/local addresses and limit response size/time. Start with 20-second requests, five redirects, 5 MiB HTML and 10 MiB per image; an exceeded limit becomes visible, not silent truncation.
- [ ] Run `npm run test -- tests/processor/extract.test.ts`; verify raw capture and extracted document remain independently retrievable. Commit.

## Task 4 — Isolated Codex cleanup and model evaluation

**Files:** `src/processor/{context,codex}.ts`, `src/shared/analysis.ts`, `prompts/{cleanup.md,reader-config.json}`; tests `tests/processor/context.test.ts`, `tests/processor/analysis.test.ts`.

**Interfaces:** `buildArticleInput(job:JobLease,document:ArticleDocument,policy:ReaderPolicy):ArticleModelInput`; `runCleanup(input:ArticleModelInput):Promise<CleanupResult>`; `validateAnalysis(input:ArticleModelInput,output:unknown):ValidatedAnalysis`.

- [ ] Add failing tests for fresh-run arguments/no resume, no A text in B’s input, no inherited memory or unrelated tools, same immutable input on retry, wrong revision/hash, invented block IDs, ambiguous quotes and chunk disagreement. Plant a unique canary in A and verify B’s assembled input excludes it.
- [ ] Implement the context contract above and schema validation. Model output may propose classifications/hide decisions; it cannot modify originals or global settings. Invalid/uncertain decisions retain text. Give an entire job a 10-minute processing limit; failed cleanup leaves the extracted article readable and separately marks analysis unavailable.
- [ ] Run `npm run test -- tests/processor/context.test.ts tests/processor/analysis.test.ts`; then compare candidate models on at least 20 representative captures. Require zero invented text/spans or cross-article leakage, and review useful-storytelling preservation. Record the model/prompt decision and commit. No user-specific training or shared article memory.

## Task 5 — Complete the approved reading and organization UI

**Files:** `src/web/{Articles,Reader}.tsx`, `src/web/styles.css`, `src/api/articles.ts`; tests `tests/ui/reader.spec.ts`.

**Interfaces:** Persist `archived`, `bookmarked`, `assessmentsHidden`, category/topic overrides, `manualOrder` and version-aware `readingPosition` through `ArticlePreferencesPatch`. Reading position is a stable block ID plus within-block fraction; reset safely if its revision changes.

- [ ] Add UI cases asserting archive/default filtering and undo; per-article assessment visibility; exact original URL in the footer; original/clean toggle; useful images; custom categories/topics and manual ordering; search and publication/capture sorting; reading-position restoration without pagination.
- [ ] Implement the approved dark mobile layout and header controls. Display processing failures/queued captures compactly. Full-text results identify matches in hidden passages without changing cleanup preferences. Keep all user preferences when a new analysis arrives.
- [ ] Run `npm run test:ui -- tests/ui/reader.spec.ts` at 320px, 390px and desktop widths. Check keyboard use and native scrolling. Commit.

## Task 6 — Evidence-based factual assessments, after core reading works

**Files:** `prompts/fact-check.md`, `src/processor/fact-check.ts`, assessment schemas in `src/shared/analysis.ts`, reader annotations; tests `tests/processor/fact-check.test.ts`.

**Interfaces:** `runFactCheck(input:FactCheckInput):Promise<FactCheckResult>` uses the same revision envelope and fresh-context rule. This job is independent of capture/cleanup and never blocks article availability.

- [ ] Add fixtures proving that a sourced contradiction can be annotated; opinion/lack of evidence is not labelled a lie; citations belong to the actual claim; failed retrieval leaves the claim unverified; Hide assessments removes panel and inline markers together.
- [ ] Implement a separate restricted research run allowing only evidence lookup, not filesystem/shell/apps. Store exact claim, source URLs, evidence, qualification and check time. Show contradictory/disputed/unverified labels; do not infer intent to deceive or alter the article body.
- [ ] Run `npm run test -- tests/processor/fact-check.test.ts` and the assessment UI case. Enable this extra only after evidence quality passes review; marketing detection already ships with Task 4. Commit.

## Task 7 — Backup, deployment and handoff

**Files:** `scripts/{backup,restore}.ts`, `docs/{decisions,handoff}.md`; tests `tests/recovery.test.ts`.

**Interfaces:** `npm run backup -- <directory>` exports authoritative tables, object manifest and files; `npm run restore -- <directory>` verifies hashes, restores into a clean target and rebuilds FTS. Never restore by silently overwriting a populated target.

- [ ] Add a restore test with archived articles, hidden assessments, raw captures/images and a newer analysis revision; assert the same user preferences, source text, URLs and searchable results after recovery.
- [ ] Back up ordinary records and R2 objects independently of the rebuildable search index. Write a dated backup to the configured destination once per day when the laptop processor is running; start with a local copy independent of hosted storage. Do not rely on D1’s virtual-table export mode as an importable D1 backup. Document startup, pause, retry, model/config version, access setup and recovery. Keep operator secrets out of the model subprocess environment.
- [ ] Run `npm run test`, `npm run test:ui` and `npm run build`. In a private deployed test, submit Telegram text/link/image, stop/restart the laptop process, verify retrieval on the phone, and test anonymous/alternate-host denial. Record only checks actually passed. Commit and hand over.

## Maintaining development context

Keep `AGENTS.md` short: invariants, file map and verification commands. `docs/decisions.md` records chosen model/config/schema versions and reasons. `docs/handoff.md` records completed tasks, last passed checks and concrete blockers; update it at each milestone. A new development session reads those files and the spec, rather than requiring this whole chat or a dump of saved articles. Use synthetic fixtures unless real examples are intentionally selected; keep production captures and credentials out of Git.

## Verified references

- [Codex noninteractive runs](https://developers.openai.com/codex/noninteractive) and [configuration](https://developers.openai.com/codex/config-reference): session, schema, memory and tool controls. Installed CLI help was also checked on 30 November 2026; preflight must revalidate flags against the version actually used.
- [Codex model selection](https://developers.openai.com/codex/models): Luna is a candidate, subject to account availability and evaluation.
- [ChatGPT memory](https://help.openai.com/en/articles/8590148-memory-in-chatgpt): separate UI chats are not automatically unpersonalized.
- [Workers static assets](https://developers.cloudflare.com/workers/static-assets/), [D1 FTS5](https://developers.cloudflare.com/d1/sql-api/sql-statements/) and [Worker access controls](https://developers.cloudflare.com/workers/configuration/cloudflare-access/).
- [D1 virtual-table export limitation](https://developers.cloudflare.com/changelog/post/2026-11-12-d1-export-virtual-tables/): recreate the derived search index during recovery.
