#!/usr/bin/env node
// Release helper: bumps the version, dates the CHANGELOG, tags, pushes,
// publishes to npm (with interactive `npm login` if needed) and creates the
// GitHub release from the CHANGELOG section.
//
// Usage:
//   npm run release -- <patch|minor|major|x.y.z> [--dry-run] [--yes]
//   npm run release -- --publish-only [--yes]   # re-run publish steps for the current version
//
// Every publish step is idempotent (skipped if the tag, npm version or GitHub
// release already exists), so a failed run can be resumed with --publish-only.
import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import readline from 'readline/promises';

const CHANGELOG = 'CHANGELOG.md';
const BRANCH = 'main';

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const bump = args.find((a) => !a.startsWith('--'));
const dryRun = flags.has('--dry-run');
const yes = flags.has('--yes');
const publishOnly = flags.has('--publish-only');

function run(cmd, cmdArgs, opts = {}) {
  return execFileSync(cmd, cmdArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
}

function tryRun(cmd, cmdArgs) {
  try {
    return run(cmd, cmdArgs);
  } catch {
    return null;
  }
}

function interactive(cmd, cmdArgs) {
  const res = spawnSync(cmd, cmdArgs, { stdio: 'inherit' });
  if (res.status !== 0) fail(`${cmd} ${cmdArgs.join(' ')} failed`);
}

function fail(msg) {
  console.error(`\n✖ ${msg}`);
  process.exit(1);
}

function step(msg) {
  console.log(`\n▶ ${msg}`);
}

function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
  if (!m) fail(`Not a plain semver version: ${v}`);
  return m.slice(1).map(Number);
}

function nextVersion(current, kind) {
  const [maj, min, pat] = parseVersion(current);
  if (kind === 'major') return `${maj + 1}.0.0`;
  if (kind === 'minor') return `${maj}.${min + 1}.0`;
  if (kind === 'patch') return `${maj}.${min}.${pat + 1}`;
  parseVersion(kind);
  return kind;
}

function isGreater(a, b) {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

// Returns { start, end, body } for the "## [<name>]" section of the changelog.
function changelogSection(text, name) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.startsWith(`## [${name}]`));
  if (start === -1) return null;
  let end = lines.findIndex((l, i) => i > start && l.startsWith('## ['));
  if (end === -1) end = lines.length;
  return { start, end, body: lines.slice(start + 1, end).join('\n').trim() };
}

async function confirm(question) {
  if (yes) return;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${question} [y/N] `);
  rl.close();
  if (!/^y(es)?$/i.test(answer.trim())) fail('Aborted');
}

function ensureNpmLogin() {
  let user = tryRun('npm', ['whoami']);
  if (!user) {
    step('Not logged in to npm — starting `npm login`');
    interactive('npm', ['login']);
    user = tryRun('npm', ['whoami']);
    if (!user) fail('npm login did not succeed');
  }
  console.log(`  npm user: ${user}`);
}

// --- Preflight -------------------------------------------------------------

if (!bump && !publishOnly) {
  fail('Usage: npm run release -- <patch|minor|major|x.y.z> [--dry-run] [--yes] | --publish-only');
}

step('Preflight checks');
if (!tryRun('gh', ['auth', 'status'])) fail('GitHub CLI not authenticated — run `gh auth login`');

const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
if (branch !== BRANCH) fail(`Releases must be cut from ${BRANCH} (currently on ${branch})`);
if (run('git', ['status', '--porcelain'])) fail('Working tree is not clean');

run('git', ['fetch', '--quiet', '--tags', 'origin', BRANCH]);
const behind = run('git', ['rev-list', '--count', `HEAD..origin/${BRANCH}`]);
if (behind !== '0') fail(`${BRANCH} is ${behind} commit(s) behind origin — pull first`);

const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const published = tryRun('npm', ['view', pkg.name, 'version', '--prefer-online']);
const version = publishOnly ? pkg.version : nextVersion(pkg.version, bump);
const tag = `v${version}`;

console.log(`  package:   ${pkg.name}`);
console.log(`  current:   ${pkg.version} (npm latest: ${published ?? 'unpublished'})`);
console.log(`  releasing: ${version}${dryRun ? ' (dry run)' : ''}`);

let changelog = fs.readFileSync(CHANGELOG, 'utf8');
let notes;

if (publishOnly) {
  const section = changelogSection(changelog, version);
  if (!section?.body) fail(`No "## [${version}]" section with content in ${CHANGELOG}`);
  notes = section.body;
  const tagCommit = tryRun('git', ['rev-list', '-n', '1', tag]);
  if (tagCommit && tagCommit !== run('git', ['rev-parse', 'HEAD'])) {
    console.log(`  note: ${tag} points to ${tagCommit.slice(0, 7)}, not HEAD — publishing from HEAD`);
  }
} else {
  if (published && !isGreater(version, published)) fail(`${version} is not greater than npm latest ${published}`);
  if (tryRun('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}`])) fail(`Tag ${tag} already exists`);
  const unreleased = changelogSection(changelog, 'Unreleased');
  if (!unreleased?.body) fail(`"## [Unreleased]" in ${CHANGELOG} is empty — describe the changes first`);
  notes = unreleased.body;
}

console.log('\n--- Release notes ---\n' + notes + '\n---------------------');

// --- Verify ----------------------------------------------------------------

step('Running tests');
interactive('npm', ['test']);
step('Building');
interactive('npm', ['run', 'build']);

const onNpm = () => tryRun('npm', ['view', `${pkg.name}@${version}`, 'version', '--prefer-online']) === version;
const tagOnOrigin = () => tryRun('git', ['ls-remote', '--exit-code', '--tags', 'origin', tag]) !== null;
const ghRelease = () => tryRun('gh', ['release', 'view', tag]) !== null;

if (dryRun) {
  step('Packing (dry run)');
  interactive('npm', ['pack', '--dry-run']);
  step('Plan');
  if (!publishOnly) console.log(`  bump + changelog + commit + tag ${tag}`);
  console.log(`  push ${BRANCH}${tagOnOrigin() ? '' : ` + ${tag}`}`);
  console.log(`  npm publish:    ${onNpm() ? 'skip (already published)' : 'yes'}`);
  console.log(`  GitHub release: ${ghRelease() ? 'skip (already exists)' : 'yes'}`);
  console.log('\n✔ Dry run complete — nothing was changed');
  process.exit(0);
}

await confirm(`Release ${pkg.name}@${version} to git, npm and GitHub?`);

// --- Version bump, changelog, tag -----------------------------------------

if (!publishOnly) {
  step(`Bumping version to ${version}`);
  run('npm', ['version', version, '--no-git-tag-version']);

  const today = new Date().toISOString().slice(0, 10);
  changelog = changelog.replace(/^## \[Unreleased\]\n/m, `## [Unreleased]\n\n## [${version}] - ${today}\n`);
  fs.writeFileSync(CHANGELOG, changelog);

  run('git', ['add', 'package.json', 'package-lock.json', CHANGELOG]);
  run('git', ['commit', '-m', `chore: release ${version}`]);
  run('git', ['tag', '-a', tag, '-m', `Release ${version}`]);
}

// --- Push ------------------------------------------------------------------

step('Pushing to origin');
run('git', ['push', 'origin', BRANCH]);
if (tagOnOrigin()) {
  console.log(`  ${tag} already on origin`);
} else {
  run('git', ['push', 'origin', tag]);
}

// --- npm -------------------------------------------------------------------

step('Publishing to npm');
if (onNpm()) {
  console.log(`  ${pkg.name}@${version} already published — skipping`);
} else {
  ensureNpmLogin();
  // Interactive so npm can prompt for an OTP / web authentication.
  interactive('npm', ['publish', '--access', 'public']);
}

// --- GitHub release -------------------------------------------------------

step('Creating GitHub release');
if (ghRelease()) {
  console.log(`  ${tag} release already exists — skipping`);
} else {
  const notesFile = `.release-notes-${version}.md`;
  fs.writeFileSync(notesFile, notes + '\n');
  try {
    run('gh', ['release', 'create', tag, '--title', tag, '--notes-file', notesFile, '--verify-tag', '--latest']);
  } finally {
    fs.rmSync(notesFile, { force: true });
  }
}

const url = tryRun('gh', ['release', 'view', tag, '--json', 'url', '--jq', '.url']);
console.log(`\n✔ Released ${pkg.name}@${version}`);
console.log(`  npm:    https://www.npmjs.com/package/${pkg.name}/v/${version}`);
if (url) console.log(`  GitHub: ${url}`);
