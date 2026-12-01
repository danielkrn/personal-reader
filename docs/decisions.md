# Decisions

High-level decisions and current operating limits:

- Use one standalone TypeScript repository, Cloudflare Worker with static React/Vite UI, D1, private R2, and one serial laptop Node processor. No independent queue service, account system, hosted article model runtime, or multi-agent processing runtime.
- Keep six ordinary data tables: `articles`, immutable `article_versions`, `captures`, `jobs`, `categories`, and append-only `analysis_runs`; FTS is derived and rebuilt from source text.
- Keep original submissions, source text, image associations, analyses and user preferences distinct. Reprocessing appends an analysis run; it never rewrites source content or article preferences.
- Select reading titles during cleanup, without an extra model call. Store a nullable `readerTitle` in the accepted analysis: a string supplies the concise reading title, explicit null reuses the source title, and legacy results without that field remain valid. Keep the original source title immutable. Version the prompt/schema together and advertise processor prompt compatibility before claiming cleanup jobs.
- Freeze cleanup policy inputs on queued jobs so a retry cannot silently change policy. Keep Codex closed until a version-specific audit verifies effective context and tools. An explicitly configured Responses API adapter is available with `tools: []`, no conversation linkage, and `store: false`; this is not a zero-retention promise.
- Use a conservative 1,900,000 UTF-8 byte ceiling for the complete D1 version row. An oversized source remains retrievable from a capture-level immutable R2 archive, and its capture job ends visibly as `source_storage_limit` rather than producing an empty/oversized article.
- Decode D1 export SQL only in an in-memory SQLite database with a restricted `setAuthorizer`; restore ordinary records with fixed SQL and bound values into a clean, migrated target, then rebuild derived FTS.
- Run daily backups only while the laptop processor is running, into an owner-selected local destination independent of hosted storage; failed attempts wait six hours and each attempt is bounded to 30 minutes.
- Keep real Cloudflare, Telegram, phone/alternate-host Access, backup/restore, and live model checks as explicit owner release gates. Factual assessments stay disabled pending live evidence-quality review.

See [docs/rulings.md](rulings.md) for every recorded controller ruling with reason, cost if wrong, and status. See [docs/handoff.md](handoff.md) for owner setup, operator commands, checks passed and release steps.
