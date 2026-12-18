import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { initWiki } from '../commands/init.js';
import { syncWiki } from '../commands/sync.js';
import { resyncWiki } from '../commands/resync.js';
import { compileEntityCard } from '../core/compiler-engine.js';
import { loadPendingEntities, pendingEntitiesPath } from '../core/pending-entities.js';
import { callAgenticModel } from '../utils/openai-api.js';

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
      { collection: 'concepts', name: 'Deep Learning', summaries: ['wiki/summaries/Doc.md'], error: 'Request timed out.' },
    ]);

    await syncWiki(vault, { pr: false });
    expect(fs.existsSync(card())).toBe(true);
    expect(loadPendingEntities(vault)).toEqual([]);
  });

  it('retries failed cards at the end of a resync', async () => {
    await syncWiki(vault, { pr: false });
    conceptFailures = 1;
    await resyncWiki(vault, { pr: false });
    expect(fs.existsSync(card())).toBe(true);
    expect(loadPendingEntities(vault)).toEqual([]);
  });

  it('reports only the sources that were not merged yet', async () => {
    const sources = ['a', 'b', 'c'].map((n) => ({ summaryTitle: n, summaryPath: `/${n}.md`, summaryContent: n }));
    vi.mocked(callAgenticModel)
      .mockResolvedValueOnce('---\ntype: Concept\n---\n# X')
      .mockRejectedValueOnce(new Error('boom'));
    await expect(
      compileEntityCard({
        absoluteWikiRoot: vault, schemaName: 'concepts', entityName: 'X', sources, maxSummariesPerBatch: 1,
        template: { promptTemplate: '$VALUE', schemaProperties: '' },
      })
    ).rejects.toMatchObject({ remainingSources: [sources[1], sources[2]] });
  });
});
