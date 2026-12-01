# Personal Reader

I kept saving interesting articles and posts from websites, LinkedIn and Telegram, then rarely went back to read them. “Read later” had become a fairly permanent arrangement.

I wanted one private place to organise those saves and read them comfortably on my phone, without wading through ads, filler and self-promotion. Personal Reader collects them into a searchable library and uses optional AI cleanup to hide clutter, while keeping the original wording, useful images and source links. Hidden passages can be restored; useful storytelling stays.

![Personal Reader articles and reading screens](assets/reader-preview.svg)

## How it works

Send a URL to your Telegram bot to fetch the linked page. Forward a post, or start an unforwarded post with `/post `, to save its supplied text and media. The receiver stores the submission and queues work. A processor running on your laptop leases queued jobs, retrieves and extracts readable text and images, then publishes them to the reader. Captures retain the submitted URL, original text and media; optional cleanup hides selected passages reversibly and never rewrites the stored source. Failed or incomplete captures are reported instead of quietly becoming fiction.

For public GitHub repository links, the reader presents a concise overview based on the repository description and README, with relevant README images and a link to the repository. It leaves out ads, hype, file listings, navigation, statistics, badges, settings and configuration clutter. The saved source remains available in Original view; if AI is unavailable, only clear source excerpts are used, or the reader says **Overview unavailable**.

In local mode, the loopback Worker, D1 database, R2 files, processor and reader all run on the laptop. For private hosting, the Worker uses Cloudflare D1 and a private R2 bucket; the laptop processor connects to it. Telegram can deliver to a hosted webhook, or use the local polling bridge. The app includes search, bookmarks, archive, reading-position restore, image galleries, original-text view and permanent deletion with confirmation.

## Run locally

Prerequisites: Git, npm, and Node.js 24.14.0 or newer.

```sh
git clone "<repository-url>" personal-reader
cd personal-reader
npm ci
npm run local
```

Replace `<repository-url>` with this repository or your fork. The app builds, applies local migrations, starts at [http://127.0.0.1:8787](http://127.0.0.1:8787), and seeds two clearly labeled sample posts. No Cloudflare account or Telegram bot is needed for the demo. Stop with Ctrl-C. Local data and secrets live in the ignored `.reader-data/` directory; keep it private. Do not expose this loopback server publicly.

To try a link or supplied post while the app runs:

```sh
npm run local:capture -- https://example.com/article
npm run local:capture -- '/post Your supplied text here'
```

### Optional Telegram intake and AI cleanup

Create a bot with Telegram's BotFather, then run `npm run local:telegram:setup` in an interactive terminal. Enter the token at its hidden prompt and send the printed one-time `/start <code>` to your bot. Then restart with `npm run local`. The local bridge polls Telegram and forwards unchanged updates to the loopback Worker. It needs no public URL. Stop any existing webhook or other poller first; the bridge will not remove a webhook for you. Pairing alone does not enable AI cleanup.

To enable cleanup, stop the app and run:

```sh
npm run local -- --codex
```

This uses your ChatGPT sign-in through a fresh, isolated Codex CLI process for each article revision. On macOS, the launcher looks for the CLI bundled with the ChatGPT desktop app; set `READER_CODEX_PATH` to an installed Codex CLI when needed. A file-backed ChatGPT login is required; if a login is missing or keychain-only, cleanup pauses until a file-backed CLI login is available. The isolation preflight must pass. The default model is `gpt-6-luna`, hosted by OpenAI; no API key is needed. The laptop needs internet access and must stay awake while jobs run. Article content is kept separate from personal Codex instructions, memories and chat history. Cleanup returns a concise reading title and reversible hide decisions/suggestions; the source title and body remain stored. Capture continues independently if cleanup is unavailable.

An optional Responses API cleanup backend requires `READER_CLEANUP_BACKEND=responses`, `READER_CLEANUP_MODEL` and processor-side `OPENAI_API_KEY`. Optional factual checks use the Responses API with web search and require matching `READER_FACT_CHECK_ENABLED=true` and `READER_FACT_CHECK_MODEL` settings on Worker and processor, plus processor-side `OPENAI_API_KEY`. They remain off pending live evidence review. `--codex` enables neither option.

## Article and category API

Submit URLs directly to the processing queue with `POST /api/articles`, track them at `GET /api/captures/:captureId`, and read/update/delete stored articles through the existing article routes. Categories support create, list, read, rename and delete. Requests use the existing private-access and same-origin rules. See [API reference and curl examples](API.md).

## Private Cloudflare deployment

Hosting also requires a Cloudflare account, a D1 database, a private R2 bucket, Cloudflare Access, and a laptop for the processor. Replace the placeholder IDs and values in `wrangler.jsonc`; provision the resources and secrets yourself. Apply every migration, `0001.sql` through `0010_article_deletion.sql`, with `npx wrangler d1 migrations apply personal-reader --remote`, then run `npm run deploy`. Configure Access for the owner and add narrow bypass applications for `/api/telegram` and `/api/processor/*`: the Worker separately validates the Telegram secret/sender or processor bearer token. Do not bypass the rest of the API. Set `READER_PROCESSOR_URL` and `READER_PROCESSOR_TOKEN` on the laptop, matching the Worker URL and `PROCESSOR_TOKEN`, then run `npm run processor`.

The repository does not create Cloudflare resources, apply hosted migrations, register a Telegram webhook, or keep those credentials for you. Development notes, including the product specification, implementation plan, handoff and visual references, live in a local-only `docs/` directory. They are not included in repository clones.
