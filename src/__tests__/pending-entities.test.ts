import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { initWiki } from '../commands/init.js';
import { syncWiki } from '../commands/sync.js';
import { resyncWiki } from '../commands/resync.js';
import { compileEntityCard } from '../core/compiler-engine.js';
import { loadPendingEntities, pendingEntitiesPath, retryPendingEntities, savePendingEntities } from '../core/pending-entities.js';
import { callAgenticModel, isNonRecoverableError } from '../utils/openai-api.js';

vi.mock('child_process', () => ({ execSync: vi.fn(() => Buffer.from('')) }));
vi.mock('../utils/openai-api.js', () => ({
  preflightModelCheck: vi.fn(() => Promise.resolve()),
  isNonRecoverableError: vi.fn(() => false),
  callAgenticModel: vi.fn(),
}));

describe('pending entity cards', () => {
  let dir: string;
  let vault: string;
  let conceptFailures: number;
  const card = () => path.join(vault, 'wiki', 'collections', 'concepts', 'Deep Learning.md');

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-pending-'));
    vault = path.join(dir, 'vault');
    conceptFailures = 0;
    vi.mocked(callAgenticModel).mockImplementation(async (messages) => {
      if (messages[0].content.includes('Base Summary Extraction Prompt')) {
        return '---\ntitle: "Doc"\nconcept: ["Deep Learning"]\n---\n# Doc\nText';
      }
      if (conceptFailures > 0) {
        conceptFailures--;
        throw new Error('Request timed out.');
      }
      return '---\ntype: Concept\ntitle: Deep Learning\n---\n# Deep Learning\nText';
    });
    await initWiki(vault, { includeDefaults: true });
    fs.writeFileSync(path.join(vault, 'inbox', 'doc.md'), '# Doc\nText');
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('retries a failed card at the end of the same sync', async () => {
    conceptFailures = 1;
    await syncWiki(vault, { pr: false });
    expect(fs.existsSync(card())).toBe(true);
    expect(fs.existsSync(pendingEntitiesPath(vault))).toBe(false);
  });

  it('keeps a card that fails again and compiles it on the next sync with an empty inbox', async () => {
    conceptFailures = 2;
    await syncWiki(vault, { pr: false });
    expect(fs.existsSync(card())).toBe(false);
    expect(fs.readdirSync(path.join(vault, 'inbox'))).toEqual([]);
    expect(loadPendingEntities(vault)).toEqual([
      { collection: 'concepts', name: 'Deep Learning', summaries: ['wiki/summaries/Doc.md'], error: 'Request timed out.', attempts: 1 },
    ]);

    await syncWiki(vault, { pr: false });
    expect(fs.existsSync(card())).toBe(true);
    expect(loadPendingEntities(vault)).toEqual([]);
  });

  it('stops retrying a card after three runs', async () => {
    conceptFailures = Infinity;
    for (let i = 0; i < 3; i++) await syncWiki(vault, { pr: false });
    expect(loadPendingEntities(vault)[0].attempts).toBe(3);
    const calls = vi.mocked(callAgenticModel).mock.calls.length;
    await syncWiki(vault, { pr: false });
    expect(vi.mocked(callAgenticModel).mock.calls.length).toBe(calls);
    expect(loadPendingEntities(vault)).toHaveLength(1);
  });

  it('keeps the inbox file if the frontmatter of its summary cannot be recovered', async () => {
    vi.mocked(callAgenticModel).mockImplementation(async () => '---\ntags: [x\n---\n# Doc');
    await expect(syncWiki(vault, { pr: false })).rejects.toThrow('0 of 1 summaries');
    expect(fs.readdirSync(path.join(vault, 'inbox'))).toEqual(['doc.md']);
    expect(fs.readdirSync(path.join(vault, 'wiki', 'summaries')).filter((f) => f !== 'index.md')).toEqual([]);
  });

  it('retries failed cards at the end of a resync', async () => {
    await syncWiki(vault, { pr: false });
    conceptFailures = 1;
    await resyncWiki(vault, { pr: false });
    expect(fs.existsSync(card())).toBe(true);
    expect(loadPendingEntities(vault)).toEqual([]);
  });

  describe('with a card of several parts', () => {
    const retry = () => retryPendingEntities({
      absoluteWikiRoot: vault, concurrency: 1, maxSummariesPerBatch: 1, queuedGitCommit: async () => {},
      schemaTemplates: { concepts: { promptTemplate: '$VALUE', schemaProperties: '' } },
      stats: {
        summariesSuccess: 0, summariesFailed: 0, entitiesSuccess: { concepts: 0 }, entitiesFailed: { concepts: 0 },
        overviewsSuccess: 0, overviewsFailed: 0, indexesSuccess: 0, indexesFailed: 0,
      },
    });
    const summaries = ['wiki/summaries/a.md', 'wiki/summaries/b.md'];
    beforeEach(() => {
      for (const s of summaries) fs.writeFileSync(path.join(vault, s), '# Doc');
      savePendingEntities(vault, [{ collection: 'concepts', name: 'X', summaries, error: 'Request timed out.', attempts: 2 }]);
    });

    it('starts counting failed runs again when a part was merged', async () => {
      vi.mocked(callAgenticModel).mockResolvedValueOnce('---\ntype: Concept\n---\n# X').mockRejectedValueOnce(new Error('boom'));
      await retry();
      expect(loadPendingEntities(vault)).toEqual([
        { collection: 'concepts', name: 'X', summaries: [summaries[1]], error: 'boom', attempts: 1 },
      ]);
    });

    it('keeps the count and the error when the run is stopped', async () => {
      vi.mocked(callAgenticModel).mockRejectedValueOnce(new Error('Stopped by user'));
      vi.mocked(isNonRecoverableError).mockReturnValue(true);
      try {
        await expect(retry()).rejects.toThrow('Stopped by user');
      } finally {
        vi.mocked(isNonRecoverableError).mockReturnValue(false);
      }
      expect(loadPendingEntities(vault)).toEqual([
        { collection: 'concepts', name: 'X', summaries, error: 'Request timed out.', attempts: 2 },
      ]);
    });
  });

  it('reports only the sources that were not merged yet', async () => {
    const sources = ['a', 'b', 'c'].map((n) => ({ summaryTitle: n, summaryPath: `/${n}.md`, summaryContent: n }));
    vi.mocked(callAgenticModel)
      .mockResolvedValueOnce('---\ntype: Concept\n---\n# X')
      .mockRejectedValueOnce(new Error('boom'));
    const info = vi.spyOn(console, 'error');
    await expect(
      compileEntityCard({
        absoluteWikiRoot: vault, schemaName: 'concepts', entityName: 'X', sources, maxSummariesPerBatch: 1,
        template: { promptTemplate: '$VALUE', schemaProperties: '' },
      })
    ).rejects.toMatchObject({ remainingSources: [sources[1], sources[2]] });
    expect(info).toHaveBeenCalledWith(expect.stringMatching(/concepts\/X part 1\/3 done in .*s \(0 -> \d+ words\)/));
  });
});
