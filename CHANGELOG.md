# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Model answers that take longer than 2 minutes are logged with the model, server and number of tokens, and cards written in several parts log the sources added, the page length and each condensed piece.
- Page checks: `plugins/checks/<collection>.ts` (or `.js`) and `plugins/checks/summaries.ts` check generated pages with your own rules. A check returns `false` if the page is fine, otherwise findings. With `Level.Redo` the model corrects the page using the message and the original sources, at most `checks.max_redos` times (default 1); with `Level.Warn` the problem is only reported. A page that still fails is saved and reported. See [docs/plugins.md](docs/plugins.md#-page-checks-pluginschecks).
- `mm lint` runs the page checks as category `checks`, and `--fix checks` corrects failing pages in up to 3 attempts. `mm check-plugins` reports check files that cannot be used.
- Findings of page checks can name the wrong `texts`. `sync`, `resync` and `mm lint --fix` then correct only the lines that contain them, reject answers that change anything else except stray words that the archived files do not use, and keep every line that could be corrected. Other findings are still corrected by writing the whole page again.
- `mm lint --fix` checks the pages it wrote again, including newly compiled cards, and corrects them in the same run.
- `summary.*` and `entity.*` hook events have a `checks` field.
- `mm lint` reports missing or dead `sources` (category `sources`) and dead links (category `links`). `--fix` repairs them without a model where the right page is clear.

### Changed
- `-v` shows each model request with its duration and tokens. The full prompts, which `-v` printed before, are shown with `-vv`.
- All log lines go to stderr. Only results, such as lists and reports, are printed to stdout.
- When an entity card gets more than 10% shorter while new sources are added, that answer is discarded. The page is kept, and statements extracted from the new sources are added to it. A card that lost content is never saved.
- Cards with more new sources than fit into one request are extended with statements extracted in parallel instead of being written again for every part. They are condensed only if they are longer than `ingestion.max_entity_words` afterwards. `ingestion.min_condensed_share` (default 0.6) sets how short a condensed piece may get before it is rejected. Points are sorted by topic before condensing, and pieces with numbers that were not in the page are rejected.
- Node.js `>=22.18.0` is required, because page checks written in TypeScript run without a build step.
- More invalid YAML frontmatter is fixed without a model call: missing spaces after a list dash or key, text with colons or quotes over several lines, values that start with Markdown, and wrong indentation in block scalars.
- `mm lint --fix` lists only the problems named by its targets, and its exit code counts only their errors. Other problems of the wiki are counted in one line.
- A queued card is only given up after three runs in a row that merged none of its summaries, and stopping a run keeps the error that queued the card.
- `mm lint` shows cards that the next `sync` compiles as a hint instead of errors, and `--fix all` leaves them to `sync`. `--fix queued` still compiles them.

### Fixed
- `mm overrides` and the replay of overrides in `resync` keep the `sources` and `assets` of a page. The model could drop them before. Manual edits of `sources` are saved and replayed.
- Sources made up by the model are no longer added to entity cards.
- A summary no longer replaces the summary of another file with the same title.
- Links to pages with parentheses in their name work on the published site.

## [0.9.0] - 2026-12-20

### Added
- `ingestion.max_entity_words`: an optional word target for large entity cards. Cards near the target are condensed by topic instead of growing with every source. Off by default.
- `resync` logs the progress of entity cards, not only of summaries.
- `mm-wiki`, a second command that searches and reads the compiled wiki straight from its Markdown files: `search`, `get`, `list`, `categories`, `similar`, `links` and `stats`. A light alternative to `mm rag` that needs no server, Python, index or model. It matches words, not meaning. Built with [openapi-cli-kit](https://github.com/pkcpkc/openapi-cli-kit).
- `mm skill [wiki-path]` installs the `mm-wiki` agent skill into a vault (`.agents/skills`, or `--dir .claude/skills`).

- `mm lint` finds invalid or incomplete frontmatter, cut-off pages, queued cards and archived files without a summary. It needs no model. `--fix` repairs everything, selected categories (`yaml`, `metadata`, `cutoff`, `queued`, `unsummarized`) or single pages.

### Changed
- Pages whose frontmatter cannot be repaired are no longer saved with empty metadata. The model writes the frontmatter again from the text; if that fails, the card is queued or the file stays in the inbox.
- A card whose answer is cut off at the output limit is requested again with a word limit instead of the same prompt.
- Queued entity cards are retried automatically in at most 3 runs.
- `overrides` no longer saves a page if the model returns invalid frontmatter.
- Log lines have a standard format with local date and time, level and area: `2026-12-18 14:20:29 INFO  [sync] ...`. Warnings and errors go to stderr. Uses `consola`.

### Fixed
- `models.request_timeout_ms` above `300000` now takes effect. Node.js used to end the request after 300 s.
- The model no longer sees or copies the `sources` list of entity cards. On cards with many sources the list used up the output limit, and entries could get lost. The engine keeps the list itself.
- Entity cards with invalid YAML frontmatter are repaired before they are saved, as summaries already were.
- Unescaped quotes in YAML frontmatter, such as a German „quote" closed with a plain `"`, and values that need quotes are fixed without a model call. If the model has to repair the frontmatter, its second attempt now gets the text that belongs to the error, and log lines name the page.
- Text between the frontmatter and the first heading of a summary no longer breaks its frontmatter.
- LLM answers cut off at the output token limit (`finish_reason: "length"`) are retried once and then rejected, instead of being saved as complete summaries or entity cards.
- Removed the misleading `[Step n]` counter from `sync` and `resync`. In `sync` it jumped by the number of all remaining summaries whenever entity cards were compiled. Card progress now names the inbox chunk its count belongs to.

## [0.8.0] - 2026-12-18

### Added
- Entity cards that fail to compile are queued in `wiki/assets/.pending-entities.json` and retried at the end of the run and on every following `sync`, even with an empty inbox. Previously they stayed missing or outdated.
- `models.max_retries` (default `4`) and `models.request_timeout_ms` (default `300000`) in `config/config.yml`.

- Ctrl+C stops `sync` and `resync` cleanly. `sync` saves its progress and continues on the next run; `resync` restores the previous wiki. Press it twice to exit immediately.

### Changed
- A failed `sync` no longer rolls back: finished work stays on the sync branch, unfinished cards are queued, and unprocessed files stay in the inbox.
- Chat, OCR and speech-to-text calls retry timeouts (at most twice), connection errors, rate limits, server errors and empty responses with increasing delays, honoring `Retry-After`.

### Fixed
- **Data loss:** a failed `sync` or `resync` ran `git checkout -- .` and `git clean -fd`, which deleted uncommitted files anywhere in the vault, including inbox files and archived originals. Neither command is used anymore.
- If OCR or speech-to-text fails, the file now stays in the inbox for the next `sync` instead of being summarized from a placeholder. `resync` reads the originals of such files from older versions again. PDFs also stay in the inbox if `pdftoppm` is missing or cannot read them; blank PDF pages are skipped.
- A file whose summary failed during `sync` is no longer archived twice.
- Transient errors that merely contain the digits `401` (e.g. `char 4012`) no longer abort the whole run as an authentication failure.

## [0.7.0] - 2026-12-04

### Added
- `npm run release` (`scripts/release.js`): one command that bumps the version, dates the changelog, tags, pushes, publishes to npm (running `npm login` interactively if needed) and creates the GitHub release. Supports `--dry-run` and `--publish-only` to resume.

### Changed
- **BREAKING: Open Knowledge Format v0.3.** The compiled `wiki/` folder now targets [OKF v0.3](https://github.com/open-knowledge-format/open-knowledge-format):
  - The bundle-root `wiki/index.md` declares `okf_version: "0.3"`, `title` and `description` instead of `type: Overview` and `timestamp`. Other keys you add there (e.g. `license`) are kept on rebuild.
  - Folder `index.md` files have no frontmatter, and list entries as Markdown links (`* [Title](My%20Page.md) - description`) instead of wikilinks.
  - Resolvable `[[wikilinks]]` in entity cards, summaries and overviews are converted to relative, percent-encoded Markdown links after each `overviews` run (also run by `sync` and `resync`). Wikilinks to pages that don't exist yet are left for a later run. Code blocks, inline code, embeds and frontmatter are never touched.
  - The engine now finalizes entity card frontmatter: `generated` is stamped as `{ by: mycelium-mind/<model>, at }`, `sources` lists the summaries the card was compiled from (merged with earlier ones), a missing `type`/`title` is filled in, and a `status` outside `draft | stable | deprecated` is dropped (absent means `stable`). Unknown keys are kept.
  - Summary `generated.by` changes from `agentic/<model>` to `mycelium-mind/<model>`.
  - Overview pages and relation clouds record `generated: { by: process:mycelium-mind/<name>, at }` instead of `timestamp`.
  - When a bare wikilink name matches several pages (e.g. a summary and a person card both called `Andrej Karpathy`), a page in the same folder wins (never the page itself), then the entity card under `collections/`. Qualify the target (`[[summaries/Andrej Karpathy|…]]`) to link elsewhere.
  - Overview scripts: `getCollection()`, `getSummaries()` and `getPagesByTag()` results now include `filePath` (bundle-relative). The bundled `timeline.js` uses it so its source links point at the summary rather than a same-named entity card.
  - Collection prompts in `library/` tell the model to keep existing Markdown links and leave `generated`/`sources` to the compiler. Re-copy them into existing vaults to pick this up.
  - `mm publish` resolves Markdown links without a leading `/` relative to the containing file (OKF v0.3 §6.2), falling back to the bundle root for older pages, and decodes percent-encoded paths. Heading anchors (`#Early Life`) are converted to the ids MkDocs generates (`#early-life`), so links to sections now land on them.
- **No more `mise`**: `.mise.toml` is removed. Node.js `>=22.12.0` is declared in `engines`, and Python `3.11` is pinned in `.python-version` (picked up by `uv venv` when `scripts/setup.js` creates `.venv`).

### Removed
- Unused `headroom-ai` runtime dependency.

### Fixed
- Flaky hook test: the failing-script case could hit the 300 ms timeout under parallel test load.
- `mm publish` on a fresh install: `requirements.txt` now includes `mkdocs`, `mkdocs-material` and `pymdown-extensions`, which the generated site needs.
- The npm package no longer ships compiled tests or stale build output: `npm run build` clears `build/` first, and `build/__tests__` is excluded from the package.
- Security: updated transitive `js-yaml` (via `gray-matter`) for GHSA-2883-xcg3-v3hh.

## [0.6.0] - 2026-11-01

### Added
- **Event hooks**: register URLs (signed `POST` with retries) or local scripts (event JSON on stdin) under `hooks:` in `config/config.yml` to get notified about wiki changes. About 35 events cover the run lifecycle, ingestion (assets, summaries, entities), overrides, resync cleanup, overviews and indexes, git (commits, branches, PRs, rollbacks), publishing, Open Notebook pushes, contradictions and watch mode. Each endpoint subscribes with event globs. Hooks are notify-only and never abort a run.
- `mm hooks list` / `mm hooks test`, plus a global `--no-hooks` flag (and `MM_HOOKS=off`).
- **`mm watch`**: Watch mode that keeps a vault processed continuously. Inbox drops are batched into `sync` runs, manual `wiki/` edits are debounced and re-created via `overrides`, and results are pushed incrementally to Open Notebook when it is reachable. A startup sweep catches up on offline edits and pending inbox files. Loop prevention is git-based: engine writes are committed to the current branch, and files whose re-creation fails are only retried after a new edit.
- `syncWiki` / `overridesWiki` accept a `commit` option to commit on the current branch without creating a PR.

### Fixed
- **`overrides` ignored files with non-ASCII names**: git quotes such paths in `--name-only` output (e.g. `"Gr\303\266\303\237e.md"`), so edits to notes like `Größe.md` were silently skipped. Paths are now read NUL-delimited.
- **`overrides` shell injection**: filenames were interpolated into shell commands (`git show HEAD:"<file>"`); LLM-derived entity names may contain `$(...)` or backticks. All git calls now run without a shell.
- **`overrides` could discard newer edits**: a file edited again while its LLM re-creation was in flight was overwritten. Such files are now skipped and picked up on the next run.
- **`overrides` recorded failed attempts**: `overrides.json` snapshots were written (and replayed by `resync`) even when re-creation failed. Only applied overrides are recorded now.
- **`sync` committed unrelated manual edits**: the final commit staged all of `wiki/`, sweeping in edits made while sync ran. It now commits only files sync wrote, plus `wiki/assets/`.
- **`check-plugins` accepted placeholders in prompt frontmatter**: placeholder checks scanned the whole `prompt.md`, but the compiler only substitutes them in the body (frontmatter is stripped). A `$VALUE` mentioned only in frontmatter passed validation while never reaching the LLM; checks now run against the body.
- **`tsx` crash in `notebook` commands**: type-only re-exports in `commands/notebook.ts` broke `npm run cli -- notebook …`; `isolatedModules` is now enabled to catch this at compile time.

### Changed
- **Open Notebook Docker port**: `scripts/docker/open-notebook.docker-compose.yml` now exposes the API on host port `8001` (was `8000`) to avoid clashing with oMLX and other local model servers on `8000`.
- **CLI: Migrated to Commander.js**: Replaced the hand-rolled argument parser and switch-based dispatcher with [Commander.js](https://github.com/tj/commander.js/). This brings standard CLI conventions including `--help` / `-h` on every command and subcommand, `--version` / `-V`, proper option parsing with type coercion, and scoped options per command. The `notebook` command now uses first-class Commander subcommands (`mm notebook push`, `mm notebook start`, etc.) instead of manual positional argument routing. No behavioral changes — all existing flags and arguments work identically.

## [0.4.0] - 2026-09-06

### Breaking Changes
- **Strict OpenAI Base URL Requirement**: Model endpoint environment variables (`BASE_MODEL_API_URL`, `OCR_MODEL_API_URL`, `IMAGE_MODEL_API_URL`) now strictly require the standard OpenAI Base URL format (e.g. `http://localhost:8000/v1` or `https://api.openai.com/v1`).
- **Removal of Legacy URL Slicing & Workarounds**: Removed implicit string slicing for `/chat/completions`. Providing a URL ending in `/chat/completions` now throws a fail-fast configuration error with guidance on using the base URL.
- If you previously set `OCR_MODEL_API_URL="http://localhost:8000/v1/chat/completions"`, update it to `http://localhost:8000/v1` or remove it to inherit `BASE_MODEL_API_URL`.

### Changed
- **Unified Model Clients**: Routed OCR image extraction in `ocrImage` through the official OpenAI SDK via `callOcrModel` in `src/utils/openai-api.ts`.
- Multi-client connection pooling: OpenAI SDK instances are cached per endpoint/API key pair.
- Local endpoint credential handling: Automatically supplies safe fallback credentials for unauthenticated local endpoints (oMLX, Ollama, vLLM).

### Fixed
- Fixed 404 HTTP errors on PDF and image OCR when inheriting `BASE_MODEL_API_URL` (closes [#2](https://github.com/pkcpkc/mycelium-mind/issues/2)). Thanks to [@adhorn](https://github.com/adhorn) for the diagnosis and reproduction!

## [0.3.0] - 2026-08-21
- Asset extraction pipeline with OCR, link rewriting, and concurrent processing utilities.

## [0.2.6] - 2026-08-10
- Transition to OKF v0.2 metadata schema with generated, status, and sources fields.
