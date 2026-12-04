# Developer Agent Guide — Mycelium Mind

Welcome! This guide outlines the development environment, tooling, and model context integrations designed to optimize your workflow when developing and maintaining **Mycelium Mind**.

---

## Runtime Environment

### Node.js

Node.js `>=22.12.0` is required (declared in `engines` in `package.json`). Use any installed Node.js that satisfies it:

```bash
npm run build
npm test
npm run cli -- <command>
```

### Python Virtual Environment (`.venv`)

The local Python virtual environment is located at `./.venv/` in the project root.

- It is created by `npm install` / `npm run setup` (`scripts/setup.js`), preferably with `uv`, which picks Python `3.11` from `.python-version`.
- All Python packages from `requirements.txt` (`knowledge-rag`, `mkdocs` and its theme/extensions) are installed in this environment.
- Always execute Python-based commands using `./.venv/bin/python` or `./.venv/bin/<executable>`.

---

## Antigravity IDE Integration (MCP Servers)

Use `headroom` and `tokensave` MCP servers to save tokens.

---

## Best Practices for Developer Agents

When performing edits or running tests on **Mycelium Mind**:

1.  **Use the correct binaries:** Never use a global `python`/`pip`; run Python tools from `.venv/bin/`. Use a Node.js version that satisfies `engines` in `package.json`.
2.  **Rely on TokenSave:** Use `tokensave` queries to explore file structures and symbol definitions before resorting to reading large directories or files.

---

## Release Process

Releases are cut from a clean, up-to-date `main` with `scripts/release.js`:

1. **Describe the changes** under `## [Unreleased]` in `CHANGELOG.md`. The script refuses to release if that section is empty.
2. **Preview** the release (runs tests, build and `npm pack --dry-run`, then lists which steps would run; changes nothing):
   ```bash
   npm run release -- minor --dry-run
   ```
3. **Release** (`patch`, `minor`, `major`, or an explicit `x.y.z`):
   ```bash
   npm run release -- minor
   ```
   This bumps `package.json`, moves the Unreleased notes into a dated version section, commits `chore: release x.y.z`, tags `vx.y.z`, pushes both to `origin`, publishes to npm, and creates the GitHub release with the changelog section as notes.

If you aren't logged in to npm, the script runs `npm login` interactively, and `npm publish` can prompt for an OTP. The GitHub CLI must already be authenticated (`gh auth login`).

Every publish step is skipped when its result already exists. If a run fails partway (e.g. at the npm OTP), finish it with:

```bash
npm run release -- --publish-only
```

> [!NOTE]
> The `prepare` script in `package.json` automatically runs `npm run build` before publishing.

