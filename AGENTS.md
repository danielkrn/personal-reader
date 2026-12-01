# Personal Reader

When the local-only `docs/` directory is present, read `docs/product-spec.md` and the assigned task brief before changes; the spec is authoritative, and `docs/implementation-plan.md` describes planned interfaces and build order. Keep these local notes authoritative and preserve the directory on disk; do not add them to Git. In a clone where the notes are absent, use the README and task brief, and summarize actual validation and blockers in your task report.

## Invariants
- Preserve original source text, typos, image associations and submitted URLs. Cleanup never regenerates the article body.
- One Articles list; archived excluded by default, Show archived includes them. No backlog or in-progress view.
- Assessment visibility is an article-level persisted preference. Originals and assessments remain stored.
- Keep sources/versions immutable during ordinary updates and user preferences separate from analysis outputs. Explicit owner-confirmed permanent deletion is the exception: remove all owned versions and originals through the guarded deletion workflow.
- Production article processing uses a fresh controlled backend request/process per article/revision/stage, never this development conversation. Codex must pass its isolation preflight; optional Responses cleanup has no tools or conversation linkage.
- Never put credentials, raw production articles or personal Codex configuration in Git or model input.
- Use explicit fail-closed authorization; no hosted data becomes public by omission.

## Execution models
- Implementation, tests and application fixes: GPT-6 Luna High.
- Independent reviews: GPT-6.1 Sol Ultra.
- GPT-6.1 Terra is the approved escalation option if implementation is blocked.
- The parent coordinates; do not dispatch subagents from an implementation task. Do not change unrelated files.

When the local-only notes are present, record actual validation and blockers in `docs/handoff.md` and keep development context in the spec, plan, decisions and handoff. Do not depend on chat history or require these private notes in a clone.

