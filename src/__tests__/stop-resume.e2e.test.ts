import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect } from 'vitest';
import { initWiki } from '../commands/init.js';
import { loadPendingEntities } from '../core/pending-entities.js';

// Runs the real CLI with real git and real signals against a fake model endpoint.
const CLI = fileURLToPath(new URL('../cli.ts', import.meta.url));
type Kind = 'ping' | 'summary' | 'card';
type Behavior = (kind: Kind, body: string) => 'ok' | 'hang' | 'auth';

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-stop-'));
  const vault = path.join(dir, 'vault');
  let behavior: Behavior = () => 'ok';
  let onHang = () => {};
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { messages } = JSON.parse(body);
      const system: string = messages[0].content;
      const kind: Kind = messages[0].role === 'user' ? 'ping' : system.includes('Base Summary Extraction Prompt') ? 'summary' : 'card';
      const action = kind === 'ping' ? 'ok' : behavior(kind, body);
      if (action === 'hang') return onHang();
      res.setHeader('Content-Type', 'application/json');
      if (action === 'auth') {
        res.statusCode = 401;
        return res.end('{"error":{"message":"bad key"}}');
      }
      const doc = messages.at(-1).content.match(/Doc[AB]/)?.[0] ?? 'None';
      const content = kind === 'summary'
        ? `---\ntitle: "${doc}"\nconcept: ["Concept ${doc}"]\n---\n# ${doc}\nText ${doc}`
        : `---\ntype: Concept\ntitle: Concept ${doc}\n---\n# Concept ${doc}\nText`;
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));

  const env: NodeJS.ProcessEnv = {
    ...process.env, MM_HOOKS: 'off',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
  };
  delete env.VITEST;
  delete env.NODE_ENV;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: vault, env, stdio: 'pipe' }).toString().trim();

  await initWiki(vault, { includeDefaults: true });
  const configPath = path.join(vault, 'config', 'config.yml');
  fs.writeFileSync(configPath, fs.readFileSync(configPath, 'utf8')
    .replace(/^  api_url: .*$/m, `  api_url: "http://127.0.0.1:${(server.address() as AddressInfo).port}/v1"`));
  fs.writeFileSync(path.join(vault, 'notes.md'), 'original');
  git('add', '-A');
  git('commit', '-qm', 'init');
  git('branch', '-M', 'main');

  // User files git clean / git checkout would have destroyed
  fs.writeFileSync(path.join(vault, 'notes.md'), 'edited');
  fs.writeFileSync(path.join(vault, 'untracked.txt'), 'mine');
  const write = (rel: string, text: string) => fs.writeFileSync(path.join(vault, rel), text);
  const read = (rel: string) => fs.readFileSync(path.join(vault, rel), 'utf8');
  write('inbox/a.md', '# DocA');
  write('inbox/b.md', '# DocB');

  /** Runs the CLI; `interrupt` sends Ctrl+C as soon as a model call hangs. */
  const mm = (args: string[], b: Behavior, interrupt = false) => new Promise<{ code: number | null; out: string }>((resolve) => {
    behavior = b;
    const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), CLI, ...args], { cwd: vault, env });
    onHang = () => { if (interrupt) { interrupt = false; child.kill('SIGINT'); } };
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (out += c));
    child.on('close', (code) => resolve({ code, out }));
  });
  const archived = () => fs.readdirSync(path.join(vault, 'wiki', 'assets'), { recursive: true })
    .map(String).filter((f) => f.includes(`processed${path.sep}`)).map((f) => path.basename(f)).sort();
  const expectUserFiles = () => {
    expect(read('notes.md')).toBe('edited');
    expect(read('untracked.txt')).toBe('mine');
  };
  const cleanup = () => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { vault, git, mm, read, write, archived, expectUserFiles, cleanup, exists: (rel: string) => fs.existsSync(path.join(vault, rel)) };
}

describe.concurrent('stopping and resuming', { timeout: 60_000 }, () => {
  it('sync: Ctrl+C while compiling cards queues them; the next sync finishes', async () => {
    const t = await setup();
    try {
      const stopped = await t.mm(['sync'], (kind) => (kind === 'card' ? 'hang' : 'ok'), true);
      expect(stopped.code, stopped.out).toBe(130);
      expect(fs.readdirSync(path.join(t.vault, 'inbox'))).toEqual([]);
      expect(loadPendingEntities(t.vault).map((e) => e.name).sort()).toEqual(['Concept DocA', 'Concept DocB']);
      expect(t.git('branch', '--show-current')).toMatch(/^sync-/);
      expect(t.git('status', '--porcelain', '--', 'wiki/summaries', 'wiki/assets')).toBe('');
      expect(t.archived()).toEqual(['a.md', 'b.md']);
      t.expectUserFiles();

      const resumed = await t.mm(['sync', '--no-pr'], () => 'ok');
      expect(resumed.code, resumed.out).toBe(0);
      expect(t.exists('wiki/collections/concepts/Concept DocA.md')).toBe(true);
      expect(t.exists('wiki/collections/concepts/Concept DocB.md')).toBe(true);
      expect(loadPendingEntities(t.vault)).toEqual([]);
      t.expectUserFiles();
    } finally { t.cleanup(); }
  });

  it('sync: Ctrl+C while summarizing keeps unfinished files in the inbox, archived only once', async () => {
    const t = await setup();
    try {
      const stopped = await t.mm(['sync', '--no-pr'], () => 'hang', true);
      expect(stopped.code, stopped.out).toBe(130);
      expect(fs.readdirSync(path.join(t.vault, 'inbox')).sort()).toEqual(['a.md', 'b.md']);
      expect(t.archived()).toEqual([]);

      const resumed = await t.mm(['sync', '--no-pr'], () => 'ok');
      expect(resumed.code, resumed.out).toBe(0);
      expect(t.archived()).toEqual(['a.md', 'b.md']);
      t.expectUserFiles();
    } finally { t.cleanup(); }
  });

  it('sync: a fatal error keeps finished work and all user files', async () => {
    const t = await setup();
    try {
      const failed = await t.mm(['sync'], (kind, body) => (kind === 'summary' && body.includes('DocB') ? 'auth' : 'ok'));
      expect(failed.code, failed.out).toBe(1);
      // DocB never got a summary; DocA may or may not have finished before the error
      expect(t.read('inbox/b.md')).toBe('# DocB');
      expect(t.exists('inbox/a.md') || t.exists('wiki/summaries/DocA.md')).toBe(true);
      expect(t.archived()).not.toContain('b.md');
      t.expectUserFiles();
    } finally { t.cleanup(); }
  });

  it('sync: a run that achieved nothing returns to the original branch', async () => {
    const t = await setup();
    try {
      const failed = await t.mm(['sync'], () => 'auth');
      expect(failed.code, failed.out).toBe(1);
      expect(t.git('branch', '--format=%(refname:short)')).toBe('main');
      expect(fs.readdirSync(path.join(t.vault, 'inbox')).sort()).toEqual(['a.md', 'b.md']);
      t.expectUserFiles();
    } finally { t.cleanup(); }
  });

  it('resync: a stopped run restores uncommitted pages, archives and the branch', async () => {
    const t = await setup();
    try {
      const synced = await t.mm(['sync', '--no-pr'], () => 'ok');
      expect(synced.code, synced.out).toBe(0);
      const cardPath = 'wiki/collections/concepts/Concept DocA.md';
      t.write(cardPath, t.read(cardPath) + '\nmanual edit');
      const before = ['wiki/summaries/DocA.md', cardPath, 'wiki/index.md'].map(t.read);
      t.write('inbox/new.md', '# New');

      for (const flags of [[], ['--no-pr']]) {
        const stopped = await t.mm(['resync', ...flags], (kind) => (kind === 'card' ? 'hang' : 'ok'), true);
        expect(stopped.code, stopped.out).toBe(130);
        expect(['wiki/summaries/DocA.md', cardPath, 'wiki/index.md'].map(t.read)).toEqual(before);
        expect(t.git('branch', '--format=%(refname:short)')).toBe('main');
        expect(t.archived()).toEqual(['a.md', 'b.md']);
        expect(t.read('inbox/new.md')).toBe('# New');
        expect(fs.readdirSync(t.vault).filter((f) => f.startsWith('.mm-'))).toEqual([]);
        t.expectUserFiles();
      }
    } finally { t.cleanup(); }
  });
});
