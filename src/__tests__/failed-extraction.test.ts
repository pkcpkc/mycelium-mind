import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { initWiki } from '../commands/init.js';
import { syncWiki } from '../commands/sync.js';
import { resyncWiki } from '../commands/resync.js';
import { processPdf } from '../core/asset-extractor.js';
import { callAgenticModel, callOcrModel } from '../utils/openai-api.js';

vi.mock('child_process', () => ({ execSync: vi.fn(() => Buffer.from('')), execFileSync: vi.fn(() => Buffer.from('')) }));
vi.mock('../utils/openai-api.js', () => ({
  preflightModelCheck: vi.fn(() => Promise.resolve()),
  isNonRecoverableError: vi.fn(() => false),
  callAgenticModel: vi.fn(),
  callOcrModel: vi.fn(),
  callSttModel: vi.fn(),
}));

describe('failed text extraction', () => {
  let dir: string;
  let vault: string;
  const assets = () => fs.readdirSync(path.join(vault, 'wiki', 'assets'), { recursive: true }).map(String);
  const summary = () => path.join(vault, 'wiki', 'summaries', 'scan.md');

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-extract-'));
    vault = path.join(dir, 'vault');
    vi.mocked(callOcrModel).mockReset();
    vi.mocked(callAgenticModel).mockImplementation(async (m) => `---\ntitle: scan\n---\n# scan\n${m.at(-1)!.content}`);
    await initWiki(vault);
    fs.writeFileSync(path.join(vault, 'inbox', 'scan.png'), 'img');
    fs.writeFileSync(path.join(vault, 'inbox', 'scan.md'), 'companion');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('keeps the file in the inbox, archives nothing and succeeds on the next sync', async () => {
    vi.mocked(callOcrModel).mockRejectedValueOnce(new Error('Request timed out.')).mockResolvedValue('real text');
    await expect(syncWiki(vault, { pr: false })).rejects.toThrow('0 of 1 summaries');
    expect(fs.readdirSync(path.join(vault, 'inbox')).sort()).toEqual(['scan.md', 'scan.png']);
    expect(assets().filter((f) => f.includes('scan'))).toEqual([]);
    expect(fs.existsSync(summary())).toBe(false);

    await syncWiki(vault, { pr: false });
    expect(fs.readFileSync(summary(), 'utf8')).toContain('real text');
    expect(fs.readdirSync(path.join(vault, 'inbox'))).toEqual([]);
  });

  it('resync replaces placeholders archived by older versions', async () => {
    vi.mocked(callOcrModel).mockResolvedValue('real text');
    await syncWiki(vault, { pr: false });
    const transcript = path.join(vault, 'wiki', 'assets', assets().find((f) => f.endsWith('scan_transcription.txt'))!);
    fs.writeFileSync(transcript, '[OCR failed for image scan.png]');

    await resyncWiki(vault, { pr: false });
    expect(fs.readFileSync(transcript, 'utf8')).toBe('real text');
    expect(fs.readFileSync(summary(), 'utf8')).toContain('real text');
  });

  it('skips blank PDF pages but fails on real errors', async () => {
    const tmp = path.join(dir, 'pages');
    vi.mocked(execFileSync).mockImplementation(() => {
      for (const n of [1, 2, 3]) fs.writeFileSync(path.join(tmp, `page-${n}.png`), 'x');
      return Buffer.from('');
    });
    const blank = Object.assign(new Error('Empty OCR response content'), { emptyContent: true });
    vi.mocked(callOcrModel).mockResolvedValueOnce('one').mockRejectedValueOnce(blank).mockResolvedValueOnce('three');
    expect(await processPdf('/x.pdf', tmp)).toBe('one\n\nthree');

    vi.mocked(callOcrModel).mockResolvedValueOnce('one').mockRejectedValueOnce(new Error('boom'));
    await expect(processPdf('/x.pdf', tmp)).rejects.toThrow('boom');
    expect(fs.existsSync(tmp)).toBe(false);

    vi.mocked(execFileSync).mockImplementation(() => { throw Object.assign(new Error('spawn'), { code: 'ENOENT' }); });
    await expect(processPdf('/x.pdf', tmp)).rejects.toThrow('not installed');
  });
});
