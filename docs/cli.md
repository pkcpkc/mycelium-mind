# Mycelium Mind CLI Command Reference 🧠

The `mycelium-mind` CLI tool can be executed using its binary alias `mm` or through `npx mm`. The CLI is built on [Commander.js](https://github.com/tj/commander.js/) and follows standard conventions:

- **`--help` / `-h`** is available on every command and subcommand.
- **`--version` / `-V`** prints the current package version.
- Options are scoped to their respective command — run `mm <command> --help` for details.
- **`--no-hooks`** is a global flag that suppresses [event hook](hooks.md) deliveries for a single invocation (e.g. `mm --no-hooks sync`). `MM_HOOKS=off` does the same via the environment.

All commands that require a `<wiki-path>` parameter (e.g., `sync`, `resync`, `publish`, `check-plugins`) have it configured as **optional** and default to `.` (the current working directory) if omitted.

---

## 🚀 Commands

### `init [wiki-path]`

Initializes a new wiki vault layout in the targeted directory:
- **Default configurations**: Creates a base MkDocs config at `config/mkdocs.yml`.
- **Default collection plugins**: Populates `plugins/collections/` with `concepts`, `persons`, and `times`.
- **Page checks**: Creates `plugins/checks/` with the support files for your own [page checks](plugins.md#-page-checks-pluginschecks).
- **Default overview scripts**: Adds `plugins/overviews/social-graph.js` and `plugins/overviews/timeline.js`.
- **Git Repo**: Initializes a local git repository inside the target directory so that changes and compilations can be version-controlled local to the vault.

```bash
# Initialize a new wiki in a subdirectory
mm init ./my-sovereign-wiki

# Initialize a new wiki in the current working directory
mm init
```

---

### `sync [wiki-path] [options]`

Runs the main incremental compiler pipeline on new documents dropped in `inbox/`:
1. **Asset Extraction (Pre-Step)**: Binary and media assets are automatically processed into text before summarization:
   - **Audio files** (`.mp3`, `.wav`, `.m4a`, `.ogg`, `.flac`, `.aac`): Transcribed to markdown/text using the configured `stt` model.
   - **Images & PDFs** (`.png`, `.jpg`, `.jpeg`, `.pdf`): Scanned and transcribed using the configured `ocr` model.
2. **Summarization**: Summarizes each document or transcribed text into `wiki/summaries/`. If another file already has a summary with the same title, the new one gets a number, such as `Report (2).md`. A file with the same name as before replaces its summary.
3. **Asset Archiving**: Archives raw source files and companion notes into dated folders inside `wiki/assets/YYYY-MM-DD/`.
4. **Entity Compilation**: Batches and updates cards under `wiki/collections/` (`concepts`, `persons`, `times`, etc.) by merging new details into existing profiles. Cards with many new sources are extended instead of written again, see below.
5. **Overviews**: Re-runs overview scripts inside a VM sandbox to regenerate registry and graph pages.
6. **MOC Rebuilding**: Rebuilds tag index pages and relationship clouds.
7. **Git Isolation**: Commits all compiled outputs local to the vault's git repository.

**Failed model calls**: Timeouts, connection errors, rate limits, server errors and empty responses are retried with increasing delays (`models.max_retries`). If an entity card still fails, it is queued with its source summaries in `wiki/assets/.pending-entities.json`. Queued cards are retried at the end of the run and on following `sync` runs, even when the inbox is empty. After 3 runs in a row that merged none of its summaries, a card is no longer retried automatically; [`mm lint --fix queued`](#lint-wiki-path-options) tries it again.

**Invalid frontmatter**: Common mistakes such as unescaped quotes are fixed without a model call. Otherwise the model repairs the YAML (2 attempts), then writes the frontmatter again from the finished text (1 attempt). If that fails too, nothing is saved: a card is queued and its old version stays, and the file of a summary stays in `inbox/`.

**Cards that lose content**: Models tend to drop a little of a card each time they write it again. If a card gets more than 10% shorter than before, that answer is discarded and the existing page is extended instead, as described next. Cards below 200 words are not compared, and cards above 70% of `max_entity_words` may be condensed to that size.

**Cards with many sources**: If a card has more than `max_summaries_per_entity` new sources, or is longer than `max_entity_words` (4000 without a target), it is extended instead of written again. New cards are written first and extended from 200 words on:

1. The model extracts one to three statements per source, in up to `concurrency` parallel requests. Sources without a statement are asked for again, up to 3 tries. After that only they stay queued.
2. `mm` adds the statements to the matching sections. The rest of the page stays as it is.
3. If the page is above `max_entity_words` afterwards, its long sections are condensed in pieces to about 85% of the target. The points of a section with several pieces are first sorted by topic, so that similar points can be merged. A piece is asked for again, up to 3 tries, or stays as it is, if it comes back with less than 60% of the requested words (`ingestion.min_condensed_share`) or with a year, case number or other long number that was not in it before.

A condensed text cites only the most important sources, but the `sources` of the card always list all of them.

**Page checks**: If the vault has [checks](plugins.md#-page-checks-pluginschecks) in `plugins/checks/`, every new page is checked before it is saved. The model corrects a page with `Level.Redo` findings once (`checks.max_redos`), using the messages and the original sources. If a check [names the wrong texts](plugins.md#naming-the-wrong-texts), only their lines are corrected. A page that still fails is saved and reported by `mm lint`.

**Cards that get too long**: If the answer for a card is cut off at the model's output limit, it is requested again with a word limit. Set `ingestion.max_entity_words` to keep cards short from the start.

**Log output**: Log lines go to stderr and results, such as the problems listed by `mm lint`, to stdout. `-v` adds a line for each model request and answer, `-vv` also the full prompts. To keep the log of a long run, use `mm sync -v 2>&1 | tee run.log`.

**Slow models**: Answers that take longer than 2 minutes are printed with the model, the server that answered (behind a LiteLLM proxy) and the number of tokens. Cards with many sources are compiled in several parts: each finished part is logged with the number of sources added and the length of the page, and so is each piece that is condensed.

**Unreadable files**: If OCR, transcription or summarizing fails, the file stays in `inbox/` and is tried again on the next `sync`. Reading PDFs requires `pdftoppm` (poppler).

**Stopping and resuming**: Press Ctrl+C once to stop. Finished summaries and cards are kept, unfinished cards are queued, and files without a summary stay in `inbox/`. With PRs enabled, the progress is committed on the sync branch, which stays checked out. Run `mm sync` again to continue. The same happens when a run ends with a fatal error. A second Ctrl+C exits immediately without saving.

**Options**:
| Flag | Description |
| :--- | :--- |
| `-v, --verbose` | Show each model request with its duration and tokens. `-vv` also prints the full prompts. |
| `--no-pr` | Disable pushing the sync branch to origin and opening a pull request (PR creation is enabled by default, requiring the GitHub CLI). |

```bash
# Sync the current directory vault (creates branch and PR by default)
mm sync

# Sync a specific vault in verbose mode without creating a PR
mm sync ./my-vault -v --no-pr
```

---

### `resync [wiki-path] [options]`

Wipes the compiled entity and summary states and fully re-ingests/re-compiles all source material from archived assets. This is useful when you tweak collection prompts, update schema definitions, or modify overview scripts and want to rebuild the entire wiki from scratch.

If a resync fails or you stop it with Ctrl+C, the summaries, cards and overviews from before the run are restored, including uncommitted changes, and the resync branch is deleted. Progress is not kept. During the run, the previous pages are stored in `.mm-resync-backup-*` in the vault.

**Options**:
| Flag | Description |
| :--- | :--- |
| `--collection <name>` | Target a specific collection to rebuild (e.g. `persons`). Keeps existing summaries intact, cleans only the targeted collection's folder, compiles cards for this collection, and applies corresponding overrides. |
| `-v, --verbose` | Show each model request with its duration and tokens. `-vv` also prints the full prompts. |
| `--no-pr` | Disable branch/PR creation. |

```bash
# Rebuild the wiki from archived assets
mm resync

# Rebuild only the 'persons' collection, keeping summaries intact
mm resync --collection persons
```

---

### `lint [wiki-path] [options]`

Finds broken, incomplete and missing pages. It only reads files and needs no model. Exits with code `1` if there are errors; warnings and hints alone do not fail.

| Category | Finds | Severity | How `--fix` repairs it |
| :--- | :--- | :--- | :--- |
| `yaml` | Frontmatter that is missing or not valid YAML | error | In code if possible, otherwise with the model. The text stays as it is. |
| `metadata` | Pages without any field from the model (error), or without some required fields of the schema (warning) | error / warning | The model writes the frontmatter again from the text. The text stays as it is. |
| `sources` | `sources` (for summaries also `assets`) that do not exist (error), or pages without sources (warning) | error / warning | In code: corrects paths if exactly one file matches, and restores the sources of a summary from its `assets`. Other dead sources are kept and reported. |
| `links` | Links in the text to files that do not exist (error), and `[[wikilinks]]` without a page (warning) | error / warning | In code, see below. |
| `checks` | Pages that fail a [page check](plugins.md#-page-checks-pluginschecks) of the vault (`Level.Redo`: error, `Level.Warn`: warning), and check files that cannot be used | error / warning | The model corrects pages with `Level.Redo` findings in up to 3 attempts, using the messages and the sources of the page. If a check [names the wrong texts](plugins.md#naming-the-wrong-texts), only their lines are corrected. The page is only replaced if it has fewer problems than before. |
| `cutoff` | Text that looks cut off. This is a guess. | warning | Summaries are written again from the archived file, cards are compiled again from their summaries. |
| `queued` | Entity cards that are waiting to be compiled (hint), or failed in 3 runs in a row (error) | hint / error | Compiles them. `--fix all` only takes the ones that failed in 3 runs in a row, because the next `sync` compiles the others, also with an empty inbox. |
| `unsummarized` | Archived files without a summary | error | Writes the summary and compiles its cards. |

**Links**: `--fix links` needs no model. It corrects a link if exactly one page matches when case, `-`, `_`, punctuation and a plural "s" are ignored, or if the page is in another collection. A link to a summary is never changed to a card. Other dead links to pages become wikilinks such as `[[Topic|label]]`, which turn into links again when the page exists. Wikilinks without a page are normal for topics that have no card yet, so they are only a warning. Dead links to images and other files are only reported. Links in frontmatter and code, embeds and `#` anchors are not checked.

When a summary is fixed, entity cards that were never compiled from it are compiled too. Pages written by `--fix` are checked again, and corrected in the same run if they fail a page check.

**Options**:
| Flag | Description |
| :--- | :--- |
| `--fix [targets...]` | Fix problems. Targets are `all` (default), categories, or paths of pages, and can be combined. `yaml` often works without the model. |
| `--no-pr` | With `--fix`: do not create a branch, commit, push or open a pull request. |
| `-v, --verbose` | Show each model request with its duration and tokens. `-vv` also prints the full prompts. |

After a fix, only the problems named by the targets are listed, and the exit code counts only their errors, also those `--fix` cannot repair. Other problems of the wiki are counted in one line.

Put the wiki path and `-v` before `--fix`, because everything up to the next option counts as a target of `--fix`, and `--fix` without a target means `all`. `--fix` skips pages with uncommitted changes (with `--no-pr` only for `cutoff` and `checks`), and never rewrites the text of pages with edits saved by `mm overrides`, except for dead links.

```bash
# Report problems
mm lint

# Fix all invalid frontmatter
mm lint --fix yaml

# Repair links and sources, without a model
mm lint --fix links sources

# Correct pages that fail a page check
mm lint --fix checks

# Compile a single queued card and show each model request
mm lint . --no-pr -v --fix "wiki/collections/concepts/Deep Learning.md"

# Fix two categories in another vault without a pull request
mm lint ./my-vault --no-pr --fix yaml metadata

# Fix one page
mm lint --fix "wiki/collections/concepts/Deep Learning.md"

# Fix everything
mm lint --fix all
```

---

### `check-plugins [plugin-path]`

Scans and validates all collection plugins inside the vault's `plugins/collections/` directory in a single scan:
- **Schema Validation**: Validates `schema.yml` formatting and syntax, reporting any parsing issues.
- **Leniency**: Schemas with no custom properties (only containing `$meta` blocks) are accepted silently without errors or warnings.
- **Prompt Validation**: Validates `prompt.md` files to ensure they contain critical expected placeholders (`$VALUE`, `$EXISTING_CONTENT`, `$SUMMARY_CONTENT`).
- **Page Checks**: Loads the files in `plugins/checks/` and reports those that cannot be used.
- **Verbose Diagnostic Logging**: All warning and error logs output the **exact absolute path** of the failing schema/prompt files for straightforward troubleshooting.

```bash
# Scan and validate all collection plugins in the current vault
mm check-plugins
```

---

### `publish [wiki-path] [target-dir]`

Compiles the flat Obsidian-style markdown wiki into a standardized MkDocs static website:
- **Link Conversion**: Preprocesses flat wiki links (e.g., `[[Andrej Karpathy]]`) into relative path markdown links (e.g., `../collections/persons/Andrej_Karpathy.md`).
- **Tag Mapping**: Compiles tag relationships into a root metadata file (`tags.json`) for interactive Cytoscape graphic cloud renderings.
- **MkDocs Compilation**: Builds and compiles static HTML/JS/CSS assets to `[target-dir]`.

```bash
# Compile site to a static folder
mm publish . ./dist/site
```

---

### `overviews [wiki-path] [target-html]`

Re-compiles the overview markdown files and rebuilds folder/root indexes from the existing compiled entity cards, without making any LLM calls. If `[target-html]` is provided, also compiles the static MkDocs site at the end.

```bash
# Re-create overviews and indexes
mm overviews

# Re-create overviews and compile static site
mm overviews . ./dist/site
```

---

### `overrides [wiki-path] [options]`

Detects manual edits made to compiled markdown pages (e.g. via Obsidian), saves them as override snapshots, and re-applies them during future rebuilds.

**Options**:
| Flag | Description |
| :--- | :--- |
| `--no-pr` | Disable branch/PR creation. |
| `-v, --verbose` | Show each model request with its duration and tokens. `-vv` also prints the full prompts. |

```bash
# Save manual edits and recreate affected documents
mm overrides

# Skip PR creation
mm overrides --no-pr
```

---

### `watch [wiki-path] [options]`

Runs continuously and keeps the vault processed as you work:

- **Inbox drops** — files added to `inbox/` are batched (2s quiet period) and ingested with the same pipeline as `mm sync`.
- **Manual edits** — changes to `wiki/**/*.md` are debounced per file and re-created with the same pipeline as `mm overrides`.
- **Open Notebook** — after each run, changed documents are pushed incrementally (as `mm notebook push`). The service is probed on startup and before every push (1.5s timeout); when it is down, the push is skipped and watching continues.
- **Startup sweep** — on launch, edits made while the watcher was offline and files already waiting in `inbox/` are processed first.

Results are committed to the **current branch** (no branch or PR is created). Edit detection uses `git diff HEAD`, so the vault must be a git repository with at least one commit; without one, only inbox ingestion runs. Because the engine commits its own writes, they never register as manual edits — and a file whose re-creation fails (e.g. model endpoint down) is not retried until you edit it again, so watch mode cannot loop.

Runs are serialized: events arriving during a run are queued and handled once it finishes, with pending edits processed before inbox syncs.

If [event hooks](hooks.md) are configured, watch emits `watch.started` / `watch.stopped`, `watch.inbox.detected`, `watch.edit.detected` and `notebook.status.changed`. Each sync, overrides or push it triggers is reported as its own run with `trigger: "watch"`. Restart watch after you edit the `hooks:` config.

**Options**:
| Flag | Description |
| :--- | :--- |
| `-d, --debounce <ms>` | Quiet period before a manual edit is processed (default: `1500`). |
| `--no-notebook-sync` | Do not push to Open Notebook. |
| `--notebook <name>` / `--notebook-id <id>` | Target notebook (defaults to `notebook` in `config/config.yml`). |
| `--notebook-url <url>` | Open Notebook API base URL (default: config, `OPEN_NOTEBOOK_URL`, or `http://localhost:5055`). |
| `--api-key <key>` | Optional Open Notebook API key. |
| `-v, --verbose` | Show each model request with its duration and tokens. `-vv` also prints the full prompts. |

```bash
# Watch the current vault
mm watch

# Watch without Open Notebook, with a longer edit debounce
mm watch ~/vault --no-notebook-sync --debounce 3000
```

---

### `contradictions [wiki-path]`

Scans compiled wiki pages for internal contradictions, inconsistencies, or conflicting information across entity cards and summaries.

```bash
# Scan the wiki for contradictions
mm contradictions
```

---

### `hooks <subcommand> [wiki-path] [options]`

Inspects and tests the [event hooks](hooks.md) configured under `hooks:` in `config/config.yml`. Hooks deliver JSON events about wiki changes to URLs (signed `POST`) or local scripts (event on stdin). Delivery itself happens automatically during every command, so `mm hooks` is only for checking your setup.

| Subcommand | Description |
| :--- | :--- |
| `list [wiki-path]` | *(default)* Lists every endpoint with its target, event subscriptions, and whether its signing secret env var is set. Query strings in URLs are masked. |
| `test [wiki-path]` | Sends a test event to all endpoints (or one) and prints the result and latency per endpoint. Exits with code `1` if any delivery fails. Delivers even when hooks are disabled, so you can check an endpoint before you enable it. |

**`test` options**:
| Flag | Description |
| :--- | :--- |
| `--name <endpoint>` | Only test the endpoint with this `name`. |
| `--event <type>` | Event type to send (default: `hook.test`). The payload is a sample, not real data. |

```bash
# Show configured hooks for the current vault
mm hooks

# Send hook.test to every endpoint
mm hooks test

# Check that the 'notify' endpoint accepts a run.completed event
mm hooks test ~/vault --name notify --event run.completed
```

---

### `serve [path]`

Spawns a minimal static HTTP server to serve the compiled wiki site locally for preview.

```bash
# Serve the current directory
mm serve

# Serve a specific published site
mm serve ./dist/site
```

---

### `collection [name] [wiki-path] [options]`

Lists available collection plugins from the built-in library, or installs one into the target wiki.

**Options**:
| Flag | Description |
| :--- | :--- |
| `-f, --force` | Overwrite existing files. |
| `--from <path>` | Use a custom library path instead of the built-in library. |

```bash
# List all available collections
mm collection

# Install the 'concepts' collection
mm collection concepts ./my-wiki

# Force-overwrite an existing collection
mm collection concepts ./my-wiki --force
```

---

### `overview [name] [wiki-path] [options]`

Lists available overview scripts from the built-in library, or installs one into the target wiki.

**Options**:
| Flag | Description |
| :--- | :--- |
| `-f, --force` | Overwrite existing files. |
| `--from <path>` | Use a custom library path instead of the built-in library. |

```bash
# List all available overviews
mm overview

# Install the 'timeline' overview
mm overview timeline ./my-wiki
```

---

### `rag [wiki-path] [options]`

Starts the `knowledge-rag` MCP (Model Context Protocol) server to search your local wiki. The underlying engine is powered by [lyonzin/knowledge-rag](https://github.com/lyonzin/knowledge-rag). It reads the vault settings from `config/config.yml` (under the `rag:` key) and allows CLI flags to override configuration settings.

**Options**:
| Flag | Description |
| :--- | :--- |
| `--transport <mode>` | MCP transport mode: `stdio` \| `sse` (defaults to `sse` or the config value). |
| `--port <number>` | Port to run the SSE server on (default: `8179`). |
| `--host <address>` | Host interface to bind (default: `127.0.0.1`). |
| `--rate-limit <rpm>` | Enable sliding-window rate limiting with the specified requests-per-minute. |
| `--prometheus-port <port>` | Enable Prometheus metrics scraping on the specified port. |
| `--chromadb-wal` | Force ChromaDB Write-Ahead Logging mode (automatically enabled in `sse` mode). |

```bash
# Start standard RAG server via SSE
mm rag

# Start RAG server via local stdio for Claude Code/Claude Desktop
mm rag --transport stdio

# Start RAG server on a custom port with rate limiting enabled
mm rag --port 9000 --rate-limit 120
```

#### Client Configuration (MCP JSON)

Add the following configuration blocks to your MCP client (e.g. `claude_desktop_config.json`, Cursor, or Windsurf settings):

##### 1. For Stdio Transport (Automatic Spawning)
```json
{
  "mcpServers": {
    "mycelium-mind-rag": {
      "command": "mm",
      "args": ["rag", "/absolute/path/to/your/wiki", "--transport", "stdio"]
    }
  }
}
```

##### 2. For SSE Transport (Connecting to a Persistent Server)
First start the server via `mm rag` in the terminal, then configure the client:
```json
{
  "mcpServers": {
    "mycelium-mind-rag": {
      "type": "sse",
      "url": "http://127.0.0.1:8179/sse"
    }
  }
}
```

---

### `skill [wiki-path] [options]`

Installs the `mm-wiki` agent skill into a vault, so AI agents working there can search the wiki with [`mm-wiki`](#mm-wiki-command).

| Option | Description |
| :--- | :--- |
| `-d, --dir <path>` | Skills folder, relative to the vault (default `.agents/skills`; use `.claude/skills` for Claude Code). |
| `-f, --force` | Overwrite an installed skill, e.g. after an update. |

### `mm-wiki <command>`
<a id="mm-wiki-command"></a>

A separate, read-only command that searches the compiled `wiki/` folder directly, without the RAG server.

| Command | Description |
| :--- | :--- |
| `search <query>` | Pages by words, best first, with the best passage of each. Words in double quotes must stand together. |
| `get <page>` | A page, or one `--section` of it. Pages are named by path, title or alias. |
| `list` | Pages by `--category`, `--type`, `--tag` or `--status`. |
| `categories` | The categories, types and tags in use. |
| `similar <page>` | Related pages, with the reasons. |
| `links <page>` | Outgoing links, backlinks and links to missing pages. |
| `stats` | Page counts, missing pages and invalid frontmatter. |

```bash
mm-wiki search '"interest rate" policy' --category concepts --limit 5 --json
```

- **Vault**: `--vault`, else `MM_VAULT`, else the nearest folder with a `wiki/` from the current one upwards.
- **Output**: text, or JSON with `--json`. Errors go to stderr.
- **Exit codes**: `0` done (also when nothing is found), `1` wrong usage or no vault, `2` no such page or section, `3` several pages with that name.
- **Not searched**: `wiki/assets/` (archived originals and transcripts), indexes, the tag page, relation clouds and `-graphic` overviews.

All flags: `mm-wiki <command> --help`, or the [command reference](https://github.com/pkcpkc/mycelium-mind/blob/main/skills/mm-wiki/references/commands.md).

### `notebook <subcommand> [options]`

Integrates Mycelium Mind with [Open Notebook](https://github.com/lfnovo/open-notebook), an open-source, self-hosted alternative to Google's NotebookLM.

This provides an optional, interactive frontend for multi-document synthesis, source-cited chat, and AI-generated multi-speaker audio podcasts.

The `notebook` command uses proper Commander.js subcommands. Run `mm notebook --help` to see all subcommands, or `mm notebook <subcommand> --help` for specific options.

#### Data Flow & Delta Sync
The integration is strictly **one-way (Mycelium Mind $\to$ Open Notebook)**. Mycelium Mind remains the single source of truth in Git. Open Notebook serves as an interactive projection and research workbench.

Pushes are **stateless, idempotent, and incremental**:
- **Idempotency & Zero-Reindexing:** Each card and summary is hashed (SHA-256). Re-running `mm notebook push` compares local hashes against the target notebook. Unchanged documents are automatically skipped with **zero network overhead and zero re-indexing**.
- **Delta Uploads:** Only documents modified or created since the last push are uploaded and processed.
- **Orphan Pruning:** If markdown files were deleted locally, passing `--prune` cleanly deletes the matching sources in Open Notebook.
- **Forced Sync:** Passing `-f, --force` bypasses hash verification to re-upload all matching documents.

#### Subcommands

| Subcommand | Description |
| :--- | :--- |
| `push [wiki-path]` | Incrementally synchronize compiled entity cards and summaries into Open Notebook *(default subcommand)*. |
| `start` \| `up [wiki-path]` | Start Open Notebook Docker containers (auto-configures models). |
| `stop` \| `down` | Stop Open Notebook Docker containers. |
| `configure [wiki-path]` | Re-synchronize AI provider credentials and model assignments without restarting containers. |
| `status [wiki-path]` | Display full environment health (Colima, Docker, containers, API). |
| `list [wiki-path]` | List all notebooks with their IDs and source counts. |
| `create <name> [wiki-path]` | Create a new notebook in Open Notebook. |
| `colima <action>` | Direct Colima runtime controls (`start` \| `stop` \| `status`). |

#### Push Options
| Flag | Description |
| :--- | :--- |
| `-f, --force` | Re-upload all matching documents even if hashes are unchanged. |
| `--prune` | Delete remote sources that were deleted or renamed in your vault. |
| `--dry-run` | Preview sync operations without making any mutations. |
| `--filter <mode>` | Choose what content is pushed: `all` \| `collections` \| `summaries` (default: `all`). |
| `--concurrency <num>` | Max concurrent upload requests (default: `1`). |

#### Shared Notebook Options
These options are available on all notebook subcommands (except `colima`):

| Flag | Description |
| :--- | :--- |
| `--notebook <name>` | Target Open Notebook by name (defaults to `[MM] <vault-name>`). Auto-created if it doesn't exist. |
| `--notebook-id <id>` | Target an explicit Open Notebook ID (e.g. `notebook:01jf8...`). |
| `--notebook-url <url>` | Base URL of the Open Notebook backend (default: `http://localhost:5055`). |
| `--api-key <key>` | Optional API key if Open Notebook is running with authentication enabled. |

#### Start/Stop Options
| Flag | Description |
| :--- | :--- |
| `--colima` | Also start or stop the Colima container runtime. |
| `--no-configure` | Skip automatic model configuration upon container start. |

#### Running Open Notebook with Colima on macOS

Colima provides a fast, lightweight, and open-source Docker runtime for macOS without the overhead or licensing constraints of Docker Desktop.

```bash
# 1. Install prerequisites via Homebrew
brew install colima docker docker-compose

# 2. Check environment status
mm notebook status

# 3. Start Colima + Open Notebook containers (auto-configures models)
mm notebook start

# 4. Push your vault to Open Notebook
mm notebook push

# 5. Stop Open Notebook (and stop Colima runtime too)
mm notebook stop --colima
```

#### Centralized Model Configuration in `config/config.yml`

You can centralize all AI model settings for both Mycelium Mind (Compiler, Overviews, OCR, STT) and Open Notebook directly in your vault's `config/config.yml` under a unified `models:` block:

```yaml
# Centralized AI Models (Single source of truth for Compiler, Overviews, and Open Notebook)
models:
  base: "agentic"                 # Main LLM for chat, summaries & entity synthesis
  ocr: "ocr"                      # Vision/OCR model for scanned documents, PDFs & images
  image: "agentic"                # Image understanding & multimodal analysis
  embedding: "embeddings"         # Embedding model for vector indexing
  stt: "stt"                      # Speech-to-Text model for audio files (.mp3, .wav, .m4a)
  tts: "tts"                      # Text-to-Speech model for voice & podcast synthesis
  api_url: "http://127.0.0.1:8000/v1" # Local OpenAI-compatible API endpoint

notebook:
  target: "[MM] Sovereign Credit Rating"
  url: "http://localhost:5055"
  concurrency: 1
  # Optional: override model settings specifically for Open Notebook
  # model_api_url: "http://127.0.0.1:8000/v1" # Used verbatim (e.g. for bare-metal or custom network)
  # model_provider: "openai"                  # Overrides models.provider
  # model_api_key: "my-key"                   # Overrides models.api_key / BASE_MODEL_API_KEY
  # models:
  #   chat: "custom-notebook-chat-model"      # Overrides models.base specifically for Open Notebook
```

When running `mm notebook start` or `mm notebook configure`:
- **Default (Inherited Fallback):** If `notebook.model_api_url` (or `notebook.models.api_url`) is omitted, Mycelium Mind automatically inherits your top-level `models.api_url` (or `BASE_MODEL_API_URL`), bridging `127.0.0.1` or `localhost` to `http://host.docker.internal:8000/v1` for the Open Notebook Docker container.
- **Explicit Override (Verbatim):** If you explicitly specify `notebook.model_api_url` or `notebook.models.api_url`, Mycelium Mind uses your URL verbatim without automatic Docker loopback rewriting (ideal for bare-metal setups, remote model servers, or custom container networking).

> [!TIP]
> **Modality Mapping & Automation**:
> - `chat`, `summary`, and `transformation` slots automatically inherit from `models.base`.
> - `embedding` inherits from `models.embedding`.
> - `stt` and `tts` inherit from `models.stt` and `models.tts` (or remain unconfigured if omitted).
> - Specific overrides can be placed directly on `notebook` (`model_api_url`, `model_provider`, `model_api_key`) or under `notebook.models` (`chat`, `summary`, `api_url`, etc.) whenever you want Open Notebook to diverge from Mycelium Mind's defaults.
> - You can re-apply model configuration at any time without container restarts using:
>   ```bash
>   mm notebook configure
>   ```

* **Host Endpoint:** Use `http://host.docker.internal:8000/v1` in Open Notebook (enables containers to communicate with host oMLX).
* **Embeddings:** **`mlx-community/bge-m3-mlx-fp16`** (~1.1 GB). Pick FP16 over 8-bit to avoid cosine distance degradation across dense technical/multilingual texts.
* **Speech-to-Text (STT):** **`mlx-community/whisper-large-v3-turbo`** (~1.6 GB). Pick FP16 over 4-bit (`q4`) to avoid transcription errors on acronyms, numbers, and accents.
* **Text-to-Speech (TTS):** **`mlx-community/Kokoro-82M-bf16`** (~170 MB). Pick bf16 over 4-bit to prevent acoustic slurring and robotic artifacts.
* **Chat & Compiler LLM:** **`mlx-community/Qwen2.5-14B-Instruct-4bit`** (~8.5 GB for 16-24GB Macs) or **`mlx-community/Qwen2.5-32B-Instruct-4bit`** (~19 GB for 32GB+ Macs). Reusable across both Mycelium Mind's compiler (`.env`) and Open Notebook chat.

> [!IMPORTANT]
> **Connecting Open Notebook (Docker) to Local oMLX (Mac Host):**
> * **Basis-URL / Base URL:** In the Open Notebook UI (*Settings > Models & Credentials*), you must specify **`http://host.docker.internal:8000/v1`**. Do **not** use `http://127.0.0.1:8000/v1` or `localhost`, because inside the container `127.0.0.1` refers to the container itself, while `host.docker.internal` bridges back to your host macOS network.
> * **API Key:** If oMLX authentication is enabled, pass your key from `~/.omlx/settings.json` (under `auth.api_key`). If disabled, any dummy string is accepted.

> [!TIP]
> **Provider Selection Tip — Configure oMLX under the "OpenAI" Preset:**
> Open Notebook's dedicated "oMLX" preset may only expose Language and Embedding modalities because Open Notebook does not yet register oMLX's newer TTS (`Kokoro`) and STT (`Whisper`) endpoints.
> To unlock **all 4 modalities** (Language, Embedding, STT, and TTS), configure your local oMLX endpoint under the **OpenAI** provider preset with Base URL `http://host.docker.internal:8000/v1`. This enables assigning models to all 4 capability slots simultaneously.

---

## ⚙️ Wiki Configuration (`config/config.yml`)

Each wiki vault has a configuration file located at `config/config.yml` that governs pipeline execution settings and option variables.

### RAG Settings (knowledge-rag)

See the [`rag` command reference](#rag-wiki-path-options) above for details on configuring RAG settings (`rag.transport`, `rag.host`, `rag.port`, `rag.rate_limiting`, `rag.prometheus`) in `config.yml`.

### Hooks Settings

The `hooks:` block registers URLs and scripts that receive wiki change events. See the [Event Hooks guide](hooks.md) for every option, the delivery rules and the full event catalog.

### Full `config/config.yml` Reference

```yaml
# ==============================================================================
# Mycelium Mind & Open Notebook Configuration
# Single source of truth for all non-sensitive settings (API keys remain in .env)
# ==============================================================================

# Centralized AI Models (Compiler, Overviews, RAG & Open Notebook)
models:
  base: "agentic"                 # Main LLM for chat, summaries & entity synthesis
  ocr: "ocr"                      # Vision/OCR model for scanned documents, PDFs & images
  image: "agentic"                # Image understanding & multimodal analysis
  embedding: "embeddings"         # Embedding model for vector indexing
  stt: "stt"                      # Speech-to-Text model for audio files (.mp3, .wav, .m4a)
  tts: "tts"                      # Text-to-Speech model for voice & podcast synthesis
  api_url: "http://127.0.0.1:8000/v1" # Local OpenAI-compatible API endpoint
  max_retries: 4                  # Retries after a failed or empty model response (timeouts: at most 2)
  request_timeout_ms: 300000      # Timeout per attempt; raise it for slow local models

# Ingestion pipeline settings (continuous batching on Apple Silicon / local LLM)
ingestion:
  concurrency: 4                  # Concurrency limit for LLM calls
  inbox_chunk_size: 10            # Process inbox in macro-batches of 10 documents
  max_summaries_per_entity: 5     # Max summaries per request for an entity card; cards with more new ones are extended in several requests
  # max_entity_words: 2500        # Optional: word target for large entity cards; longer cards are condensed (default: no target)
  # min_condensed_share: 0.6      # Share of the requested words a condensed piece needs; shorter answers are asked for again (0 to 1, higher: stricter)

# Page checks in plugins/checks
checks:
  max_redos: 1                    # How often the model corrects a new page that fails a check (0: never); lint --fix tries at least 3 times

# Settings for generating wiki overviews and charts
overviews:
  script_timeout_ms: 5000

# Local RAG MCP server settings (knowledge-rag)
rag:
  transport: "sse"
  host: "127.0.0.1"
  port: 8179
  rate_limiting:
    enabled: false
    requests_per_minute: 60
    burst: 10
  prometheus:
    enabled: false
    port: 9179

# Open Notebook integration & auto-provisioning settings
notebook:
  target: "[MM] My Knowledge Base"
  url: "http://localhost:5055"
  # model_api_url: "http://127.0.0.1:8000/v1" # Optional: overrides models.api_url verbatim (e.g. bare metal)
  # model_provider: "openai"                  # Optional: overrides models.provider
  # model_api_key: "my-key"                   # Optional: overrides models.api_key / BASE_MODEL_API_KEY
  # models:
  #   chat: "custom-notebook-chat-model"      # Optional: divergent model slots for notebook
  filter:
    collections: true             # Sync entity cards (wiki/collections/)
    summaries: true               # Sync document summaries (wiki/summaries/)
    overviews: true               # Sync overview index pages (wiki/overviews/)
  concurrency: 1                  # Concurrency limit (1 recommended)

# Event hooks: notify URLs / scripts about wiki changes (see docs/hooks.md)
hooks:
  enabled: true                   # Master switch (MM_HOOKS=off or --no-hooks also disable)
  timeout_ms: 10000               # Per delivery attempt
  retries: 3                      # URL hooks only (5xx / 429 / network errors)
  retry_backoff_ms: 1000          # First retry delay, doubled per attempt
  endpoints:
    - name: notify
      url: "https://hooks.example.com/mycelium"
      events: ["run.*", "git.pr.created"]   # Globs, default ["*"]
      secret_env: MM_HOOK_SECRET            # Signs body → X-MM-Signature
      headers:
        Authorization: "Bearer ${env:MM_HOOK_TOKEN}"
    - name: reindex
      script: "./scripts/on-wiki-change.sh" # Relative to vault root; event JSON on stdin
      events: ["summary.*", "entity.*", "page.deleted"]
```
