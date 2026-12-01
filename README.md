# Personal Reader

A private mobile-first reading app that captures links and posts, preserves source text and original URLs, and supports reversible cleanup.

Articles can mix text, links, images and captions, or consist mainly of images. Useful images stay in source order among the text; unrelated interface and advertising assets are filtered conservatively. Tap an image to open its gallery. Missing retained images are marked incomplete, and original captures stay available. Public source structure and access can still require source-specific extraction support.

Each article opens at its own `/articles/<id>` URL. Use **Copy article link** in its menu to refer to it; the link keeps the reader's existing private access. The same menu offers **Delete permanently**, with confirmation. Deletion removes the article's owned stored content; unfinished file cleanup is reported and can be retried. Previously saved backups and content-free token usage history are retained.

Product requirements are in [docs/product-spec.md](docs/product-spec.md); visual reference is [docs/approved-wireframes.html](docs/approved-wireframes.html). The current operator setup and recovery procedure is [docs/handoff.md](docs/handoff.md).

## Local development

Use Node.js 24.14.0 or newer. Run `npm ci` and `npm run local` to build the app, apply migrations to a persistent local D1 database, start the Worker on `http://127.0.0.1:8787`, and run the real capture processor. Without Telegram setup, the app seeds two clearly labeled synthetic posts through the same intake route used in production. Cleanup, fact checking, and cloud backups stay off.

Stop local processes with Ctrl-C. Local D1/R2 state and random local-only webhook/processor secrets live under the ignored `.reader-data/` directory. Do not expose this loopback-only development server through a tunnel or public network. To try content while it is running, use `npm run local:capture -- https://example.com/article` or `npm run local:capture -- '/post Your supplied text here'`. URL capture fetches the source from your laptop; `/post` saves the supplied text as provided. The processor and reader UI run locally. Without pairing, Telegram delivery is not connected. Local mode does not exercise Cloudflare Access, hosted D1/R2, backups, or model analysis.

Run `npm run test`, `npm run test:ui`, and `npm run build` for local checks. `npm run dev` starts Vite alone and does not provide the Worker API.

### Enable cleanup through your existing Codex login

Stop the existing local process with Ctrl-C, then run:

```sh
npm run local -- --codex
```

This uses the desktop app's bundled Codex CLI and your existing ChatGPT login. Set `READER_CODEX_PATH` if the executable is installed elsewhere. The default cleanup model is `gpt-6-luna`; `READER_CLEANUP_MODEL` can select another supported model. The model still runs on OpenAI's servers and uses your normal Codex allowance, so your Mac needs internet access and must stay awake to process articles.

The reader creates a private, ignored `.reader-data/codex-reader-home` and copies only the standard login cache into it on first use. Later starts keep its refreshed login. Personal Codex instructions, configuration, memories, skills and chat history are not copied. The login cache is sensitive: keep it private and out of Git. A custom source `CODEX_HOME` is respected. Keychain-only or missing logins require signing in to the separate reader profile; setup reports a pause rather than switching to an API key.

Each article/revision gets a fresh ephemeral Codex process, its own temporary read-only directory, and only its article packet and cleanup policy. External tools, memory and inherited instructions are disabled and checked before processing. Original text and URLs remain stored; cleanup returns reversible hide decisions and suggestions. Existing queued articles are picked up when cleanup is enabled. Follow processing in the Terminal running the app; ephemeral jobs do not create ordinary ChatGPT or desktop Codex conversations.

Cleanup also selects the reading title in the same model call. It reuses a useful source title or extracts a concise phrase with minimal edits, preserving meaningful qualifiers, names, versions and existing author attribution while removing hype and social controls. Articles, Reading and search use that accepted title; View original text shows the stored source title and content. Older analyses stay readable, and frozen older cleanup jobs retain their original prompt/schema.

Open **Technical details** from the Articles activity button or the article menu to inspect recorded pipeline events and model usage. Article-scoped events include its capture job. Token totals cover reported reader runs only: cached input is included in input, and runs without reported counts are shown as unknown. Earlier accepted analyses without usage records remain unknown. This does not estimate an API bill or all ChatGPT account usage. The view supports filters and JSON export, with an explicit limit if the export is truncated.

The processor durably spools content-free diagnostic events under ignored `.reader-data/diagnostics` until the local API acknowledges them. Keep that directory private. Diagnostics exclude article bodies, model prompts, tokens used for authentication and raw error responses; structured error codes and run IDs are retained for troubleshooting.

This local mode does not pass API keys or enable the Responses backend. Fact checking and cloud backups remain off. If Codex authentication or the controlled runtime is unavailable, capture remains available and cleanup reports the reason.

### Optional real Telegram intake

To receive messages from the existing bot directly on this laptop, run `npm run local:telegram:setup` in an interactive Terminal. It asks for the BotFather token without echoing it, then prints a one-time `/start <code>` for you to send in the bot's private chat. Setup records only that chat's numeric sender ID in ignored `.reader-data/local-telegram.json`; the token stays there and is never placed on the command line or in Git. Do not copy the token into chat or logs.

Then run `npm run local`. The local bridge polls Telegram and forwards unchanged updates to the loopback Worker. It is optional and needs no public URL or webhook. If a webhook is active, or another process is already polling the bot, the bridge stops with an instruction; it never deletes a webhook. Pending messages are retained until the local intake confirms a durable capture. Setup skips only its exact pairing update and preserves earlier queued messages. With real Telegram enabled, synthetic demo seeding is skipped; `local:capture` remains available for local samples and marks them as synthetic input.

For accepted private messages, the bot replies once and edits that status through Received, Processing, Ready, or Needs attention. Ready confirms that captured content is readable; its message notes that AI cleanup may still be pending. Notification failures do not undo a capture; the running processor retries missing or stale feedback during its normal polling. Runtime work appears in the Terminal running the local app. Use `npm run local -- --codex` to enable cleanup; pairing Telegram alone does not enable analysis.

## Private deployment

Set the real D1 database ID in `wrangler.jsonc`, apply migrations `0001.sql` through `0010_article_deletion.sql`, and configure Cloudflare Access for the owner on every deployment hostname. Set Worker vars `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, and `ACCESS_ALLOWED_EMAIL`. Keep the R2 bucket `personal-reader-files` private with binding `ARTICLE_FILES`.

Set Worker secrets `PROCESSOR_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, and `TELEGRAM_BOT_TOKEN`. Configure `TELEGRAM_ALLOWED_SENDERS` as comma-separated numeric Telegram user/channel IDs. Use an owner-only Access application covering the enabled hostnames with the audience configured in the Worker. On each hostname add more-specific Access applications for `/api/telegram` and `/api/processor/*` with a **Bypass / Include / Everyone** policy. The Worker separately checks the webhook secret and allowed sender for the exact Telegram POST, and bearer `PROCESSOR_TOKEN` for processor routes. UI, ordinary API routes and stored captures keep their owner gate. Do not bypass all `/api`; follow the access checklist in [docs/handoff.md](docs/handoff.md).

In Telegram, send a URL to fetch the article and save it by its exact submitted URL; a short accompanying note remains in the original capture. Forward a post to keep the supplied post as its own article. For an unforwarded post with onward links, start the message or caption with `/post ` so its remaining text and links are saved as supplied content. The directive is removed from the reading text, while the full original Telegram update remains archived.

The inbox bot is [@danielkrn_reader_bot](https://t.me/danielkrn_reader_bot). It has been created; local pairing above enables polling, while a hosted webhook still needs configuring after private hosting is ready. Its token is not stored in this repository.

The resource IDs and Access values in the checked-in config are placeholders. This repository does not provision Cloudflare resources or deploy the Worker.

## Laptop processor, model settings, and backups

Set `READER_PROCESSOR_URL` and `READER_PROCESSOR_TOKEN` locally to connect the laptop processor to the Worker; run `npm run processor`. Worker `PROCESSOR_TOKEN` must match the local processor token. Keep credentials out of browser bundles and model input.

Capture runs independently of analysis. The current local workflow uses Codex with ChatGPT authentication as described above; no API key is needed. A separately billed Responses backend still exists for an explicit future choice, requiring `READER_CLEANUP_BACKEND=responses`, `READER_CLEANUP_MODEL`, and local `OPENAI_API_KEY`; the local Codex launcher does not enable it. Its `store:false` setting is not a zero-retention guarantee. Fact checking remains off until live evidence-quality and manual review pass. Its current optional backend requires matching Worker and processor settings `READER_FACT_CHECK_ENABLED=true` and `READER_FACT_CHECK_MODEL`, plus a local `OPENAI_API_KEY`; it is not enabled by `--codex`. Missing Worker configuration disables new checks; a processor mismatch pauses the fact-check stage while capture continues.

Set `READER_BACKUP_DIRECTORY` and `READER_BACKUP_ACCOUNT_ID` (or `CLOUDFLARE_ACCOUNT_ID`) locally for daily backups while the processor runs. The scheduler uses a dated folder, bounds attempts to 30 minutes, and waits six hours after a failed attempt. For manual backup, run `npm run backup -- <directory>`. Restore into an isolated target bucket/database, which may differ from the backup source; the manifest retains source provenance while explicit restore settings select the destination. Apply migrations 0001–0010 and use absent destination object keys: set `READER_RESTORE_ACCOUNT_ID`, `READER_RESTORE_BUCKET`, `READER_RESTORE_DATABASE_ID`, matching `CLOUDFLARE_ACCOUNT_ID`, and `CLOUDFLARE_API_TOKEN`, then run `npm run restore -- <backup-directory>`. New version-4 manifests include diagnostics, deletion journals and pending upload state; version-2 and version-3 backups remain readable. See [docs/handoff.md](docs/handoff.md) for the full sequence and limits.

Model comparisons require an explicit owner-selected `READER_EVAL_MODELS` list and `npm run eval:cleanup -- --live`; this makes paid API calls for 20 synthetic captures per model. The fixture set is a smoke harness, not measured accuracy. No live model comparison or winner is claimed.
