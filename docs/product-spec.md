# Personal Reader — concise plan

**Agreed goal:** Turn saved links and posts into an organized library you return to read on your phone, preserving original wording, useful images and attribution, with reversible cleanup.

**Agreed direction:** Mobile-first web app; dark mode first; Linear’s restrained colours and controls with Matter’s spacious article layout. For version 1, new items may wait for your laptop to wake. Keep useful storytelling and useful onward references; hide filler and self-promotion only when they add no value. When uncertain, retain the text.

**Recommended implementation:** A standalone, portable web app with hosted storage and a separate laptop processor. The standalone deployment direction was accepted when implementation was authorized on 30 November 2026. Keep access private through infrastructure controls, without building an app account or registration system.

- **1. Establish capture and storage.** Keep the reader and saved articles available independently of the laptop. A small always-on receiver durably stores Telegram submissions; the laptop processes the queue when awake. Save original captures and required image files, with backup and export from the start.
- **2. Add Telegram intake.** Start with one private bot accepting links and forwarded text/images; support a dedicated channel if preferred. Restrict intake to your Telegram identity/channel. Deduplicate repeat deliveries and repeated URLs while retaining capture history. Show queued, processing, ready, incomplete and failed states, with retry.
- **3. Extract and preserve.** Retrieve accessible article/post text, relevant images, captions, links and metadata. Store the original submitted source URL; also retain the resolved/canonical URL when available without replacing the original. Retain the captured HTML/message and an immutable extracted version before cleanup. Preserve wording, typos, order and image associations. Keep publication time separate from capture time; leave missing author/date unknown. For blocked or login-only pages, accept supplied text/images or a manual capture and clearly mark incomplete content.
- **4. Add the laptop AI worker.** Use Codex noninteractive processing initially; it runs on the laptop and calls an OpenAI-hosted model. Benchmark the smallest available supported model against representative captures before choosing. Return structured metadata, categories/topics and exact blocks or spans to hide—never regenerated article text. Reuse a useful source title; otherwise extract a concise, accurate title phrase with minimal edits during the same transformation, removing clickbait, follow/save requests, social counts and platform labels. Preserve meaningful qualifiers such as free, counts, product versions and useful existing author attribution; create new phrasing only when no suitable title phrase exists. Keep the original title and title-selection provenance without a visible Generated title label.
- **5. Build the article screen.** Use the approved Linear/Matter direction: minimal header toolbar, full-height single-column reading, native continuous scrolling and no pagination. Load text as a complete document; lazy-load images without layout jumps. Add text-size controls, reading-position restore, bookmark/archive actions, show-hidden controls and an original-view toggle. Put source URL, author, publication/capture dates and other metadata in a footer panel.
- **6. Build Articles.** Provide one list called Articles, with no separate backlog or in-progress view. Archived articles are excluded by default; a Show archived toggle includes them. Support archive/unarchive, full-text search, filters by source/category/topic and sorting by publication or capture date. Allow manual organization, custom categories, editable topics, bookmarks and reading order.
- **7. Add content assessments.** Show a separate panel when an article appears primarily promotional, explaining the signals without changing its wording. Then add the extra factual-checking feature: subtle inline claim markers with on-demand explanation, evidence links and check date. Distinguish contradicted, disputed and unverified claims; opinions or missing evidence are not proof of a lie. Give each article a Hide assessments / Show assessments button that controls its marketing panel and factual annotations. Remember the choice for that article across reloads and devices; keep the assessments stored and leave other articles unaffected.
- **8. Validate and release v1.** Use a representative set of website articles, LinkedIn links and Telegram posts, including multilingual text, relevant images and mixed promotion/storytelling. Check original URL and exact text preservation, reversible hiding, incomplete captures, deduplication, retries after sleep, mobile reading/search, archive filtering, per-article assessment visibility and backup restoration. Treat article content as data, not instructions to the processor; render captured content safely.

**Release bar:** An item can move from Telegram to the reader without silent loss; every displayed passage matches its captured wording; hidden passages can be restored; failed captures are visible; and saved articles remain readable while the laptop sleeps.

**Scope:** Text articles/posts and related images. No multi-user accounts, native mobile app, automatic translation or rewriting. Videos, audio and PDF extraction are outside the initial brief. Factual checking follows the reliable capture-and-reading workflow.

## Article URLs and deletion

Each stored article has a stable private URL at `/articles/<articleId>`, independent of its title, archive state and current source revision. Opening, refreshing and navigating browser history must restore the correct article. Provide Copy article link in its menu. Existing owner access applies to these URLs; a URL does not grant another person access.

Add Delete permanently to the article menu, with an explicit confirmation and a Cancel action. Remove the article's owned versions, captured content, images, analysis and queued work; keep unrelated articles and shared resources intact. Retain only content-free delivery receipts and technical usage history so an old Telegram retry cannot recreate the article and token spending remains accurate. Stop stale processing from recreating deleted content. Storage failures must retain enough durable state for safe retry and must not report successful permanent removal. Older separately saved backups are outside this deletion operation.

## Mixed content and images

These requirements apply to every supported source, including ordinary websites, social posts and supplied Telegram content. An article can mix exact text, links, images and captions, or consist mainly of images. A low word count is not evidence that an image-led article is empty.

- Keep useful images at their original positions among the text, in source order. Preserve their captions, contextual links and attribution without rewriting or OCR substitution.
- Identify article images from the content region, figures and source attachments. Exclude unrelated avatars, navigation icons, tracking assets and ads; dimensions or filenames alone do not establish relevance.
- Store accepted image files with the immutable source version. Show an explicit incomplete state and a positioned placeholder if a meaningful image cannot be retrieved.
- Open images in a minimal lightbox with previous/next controls in reading order, keyboard navigation and a clear close action. Respect the current original/hidden-content view when choosing gallery images.
- Retain media references that are useful to the article. Native video/audio extraction and playback remain outside v1.

## Technical details

Provide an owner-only Technical details view from Articles and the article menu. Record structured, content-free progress and errors across capture, extraction, storage, analysis, publication and Telegram feedback. Keep offline events in a durable local spool until acknowledged and include stored diagnostics in backup/restore.

Show reported model input/output tokens, cached input as a subset, model/backend and run status. Missing usage is unknown, never zero. Totals describe recorded reader runs rather than the owner's entire ChatGPT account or a separately billed API cost. Preserve any usage reported by failed or rejected runs; historical runs without recoverable counts stay explicitly unknown.

**Technical constraint:** Telegram retains unreceived bot updates for at most 24 hours, which is why durable intake must operate independently of the sleeping laptop. An item captured as a link may still become unavailable at the source before processing; the UI must report this honestly.

**References:** [Linear interface](https://linear.app/now/behind-the-latest-design-refresh), [Matter](https://www.getmatter.com/), [Reader appearance controls](https://docs.readwise.io/reader/docs/faqs/appearance), [Telegram update retention](https://core.telegram.org/bots/api#getting-updates), [Codex noninteractive processing](https://developers.openai.com/codex/noninteractive).


## Approved wireframes

The user approved the mobile Articles, Reading and Article footer wireframes on 30 November 2026. Reference: docs/approved-wireframes.html. Review tabs and sample content are not product UI or real articles.

