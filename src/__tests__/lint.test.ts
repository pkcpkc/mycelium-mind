import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { initWiki } from '../commands/init.js';
import { createSelector, lintWiki } from '../commands/lint.js';
import { cutOffReason, lintVault } from '../core/lint.js';
import { addPendingEntities, loadPendingEntities } from '../core/pending-entities.js';
import { parseFrontmatterFromString } from '../utils/fs-utils.js';
import { callAgenticModel, preflightModelCheck } from '../utils/openai-api.js';

vi.mock('child_process', () => ({ execSync: vi.fn(() => Buffer.from('')) }));
vi.mock('../utils/openai-api.js', () => ({
  preflightModelCheck: vi.fn(() => Promise.resolve()),
  isNonRecoverableError: vi.fn(() => false),
  callAgenticModel: vi.fn(),
}));

describe('mm lint', () => {
  let dir: string;
  let vault: string;
  const ASSET = 'wiki/assets/20260101-000000/processed/doc.md';
  const SUMMARY = 'wiki/summaries/Doc.md';
  const CARD = 'wiki/collections/concepts/Deep Learning.md';
  const put = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(vault, file)), { recursive: true });
    fs.writeFileSync(path.join(vault, file), text);
  };
  const read = (file: string) => fs.readFileSync(path.join(vault, file), 'utf8');
  const found = async () => (await lintVault(vault)).map((i) => `${i.category} ${i.severity} ${i.path}`);
  const origin = `sources:\n  - resource: /assets/20260101-000000/processed/doc.md\n    title: doc.md\nassets:\n  - ${ASSET}\n`;
  const goodSummary = `---\ntype: Summary\ntitle: Doc\ntags: [a]\nconcepts: [Deep Learning]\ntimes: []\n${origin}---\n# Doc\nText.`;
  const goodCard = '---\ntype: Concept\ntitle: Deep Learning\ntags: [a]\nconcepts: []\nsources:\n  - resource: /summaries/Doc.md\n    title: Doc\n---\n# Deep Learning\nText.';
  const fix = (...targets: string[]) => lintWiki(vault, { fix: targets, pr: false });

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-lint-'));
    vault = path.join(dir, 'vault');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.mocked(preflightModelCheck).mockClear();
    vi.mocked(callAgenticModel).mockReset().mockImplementation(async (messages) => {
      if (messages[0].content.startsWith('You write YAML frontmatter')) return 'tags: [new]\nconcepts: [Deep Learning]';
      if (messages[0].content.includes('Base Summary Extraction Prompt')) return goodSummary;
      return goodCard;
    });
    await initWiki(vault, { includeDefaults: true });
    put(ASSET, 'raw');
    put(SUMMARY, goodSummary);
    put(CARD, goodCard);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('accepts a healthy vault', async () => {
    expect(await lintVault(vault)).toEqual([]);
    expect(await lintWiki(vault)).toBe(0);
  });

  it('finds every kind of problem without a model and without changing files', async () => {
    put(SUMMARY, `---\ntype: Summary\ntitle: Doc\nfindings: "a „b" c"\n${origin}---\n# Doc\nText.`);
    put(CARD, '---\ntype: Concept\ntitle: Deep Learning\n---\n# Deep Learning\nText with **bold');
    put('wiki/assets/20260102-000000/processed/lost.md', 'raw');
    addPendingEntities(vault, [{ schemaName: 'persons', entityName: 'Ada', summaryPaths: [path.join(vault, SUMMARY)], error: 'boom', attempts: 3 }]);
    const before = read(SUMMARY);
    expect((await found()).sort()).toEqual([
      `cutoff warning ${CARD}`,
      `metadata error ${CARD}`,
      'queued error wiki/collections/persons/Ada.md',
      `sources warning ${CARD}`,
      'unsummarized error wiki/assets/20260102-000000/processed/lost.md',
      `yaml error ${SUMMARY}`,
    ]);
    expect(await lintWiki(vault)).toBe(4);
    expect(read(SUMMARY)).toBe(before);
    expect(callAgenticModel).not.toHaveBeenCalled();
    expect(preflightModelCheck).not.toHaveBeenCalled();
  });

  it('does not report an archived file that was replaced by a newer copy', async () => {
    put('wiki/assets/20250101-000000/processed/doc.md', 'old');
    expect(await lintVault(vault)).toEqual([]);
  });

  it('matches file names with umlauts in either Unicode form', async () => {
    fs.rmSync(path.join(vault, ASSET));
    put('wiki/assets/20260101-000000/processed/Prüfung.md'.normalize('NFD'), 'raw');
    put(SUMMARY, goodSummary.replaceAll('processed/doc.md', 'processed/Prüfung.md'.normalize('NFC')));
    expect(await lintVault(vault)).toEqual([]);
  });

  it('fixes quotes without a model', async () => {
    put(SUMMARY, goodSummary.replace('tags: [a]', 'tags:\n  - "a „b" c"'));
    expect(await fix('yaml')).toBe(0);
    expect(parseFrontmatterFromString(read(SUMMARY)).tags).toEqual(['a „b" c']);
    expect(callAgenticModel).not.toHaveBeenCalled();
    expect(preflightModelCheck).not.toHaveBeenCalled();
  });

  it('restores lost metadata, keeps text and sources, and compiles the missing cards', async () => {
    put(SUMMARY, `---\ntype: Summary\ntitle: Doc\n${origin}---\n# Doc\nMy text.`);
    fs.rmSync(path.join(vault, CARD));
    expect(await fix('metadata')).toBe(0);
    const fm = parseFrontmatterFromString(read(SUMMARY));
    expect(fm).toMatchObject({ title: 'Doc', tags: ['new'], times: [], assets: [ASSET] });
    expect(fm.sources[0].resource).toBe('/assets/20260101-000000/processed/doc.md');
    expect(read(SUMMARY)).toContain('My text.');
    expect(fs.existsSync(path.join(vault, CARD))).toBe(true);
    expect(loadPendingEntities(vault)).toEqual([]);
  });

  it('fixes only the selected category or page', async () => {
    const broken = '---\ntype: Concept\ntitle: T\nsources:\n  - resource: /summaries/Doc.md\n    title: Doc\n---\n# T\nText.';
    put('wiki/collections/concepts/A.md', broken);
    put('wiki/collections/concepts/B.md', broken);
    addPendingEntities(vault, [{ schemaName: 'persons', entityName: 'Ada', summaryPaths: [path.join(vault, SUMMARY)], error: 'boom', attempts: 3 }]);
    await fix('yaml');
    expect(callAgenticModel).not.toHaveBeenCalled();
    vi.mocked(console.log).mockClear();
    expect(await fix('wiki/collections/concepts/A.md')).toBe(0);
    const output = vi.mocked(console.log).mock.calls.flat().join('\n');
    expect(output).not.toContain('concepts/B.md');
    expect(output).toContain('Other problems in the wiki: 2 error(s), 0 warning(s).');
    expect((await found())).toEqual(['metadata error wiki/collections/concepts/B.md', 'queued error wiki/collections/persons/Ada.md']);
    await fix('all');
    expect((await found())).toEqual([]);
  });

  it('leaves waiting cards to sync unless they are selected', async () => {
    addPendingEntities(vault, [{ schemaName: 'persons', entityName: 'Ada', summaryPaths: [path.join(vault, SUMMARY)], error: 'boom' }]);
    expect(await lintWiki(vault)).toBe(0);
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).toContain('Hint: 1 entity card(s) are waiting');
    await fix('all');
    expect(callAgenticModel).not.toHaveBeenCalled();
    expect((await found())).toEqual(['queued hint wiki/collections/persons/Ada.md']);
    await fix('queued');
    expect((await found())).toEqual([]);
  });

  it('writes missing summaries without replacing one with the same title', async () => {
    put('wiki/assets/20260102-000000/processed/other.md', 'raw');
    expect(await fix('unsummarized')).toBe(0);
    expect(read(SUMMARY)).toBe(goodSummary);
    expect(read('wiki/summaries/Doc (2).md')).toContain('20260102-000000/processed/other.md');
  });

  it('rewrites cut-off pages, but not those with saved manual edits', async () => {
    put(SUMMARY, goodSummary.replace('Text.', 'Text **cut'));
    put(CARD, goodCard.replace('Text.', 'Text,'));
    put('wiki/assets/overrides/20260101-000000/overrides.json', JSON.stringify([{ file: CARD, diff: 'x' }]));
    await fix('cutoff');
    expect(read(SUMMARY)).toContain('Text.');
    expect((await found())).toEqual([`cutoff warning ${CARD}`]);
  });

  it('leaves a page as it is if the model cannot fix it, and stops after a fixed number of calls', async () => {
    const broken = `---\ntags: [x\n${origin}---\n# Doc\nText.`;
    put(SUMMARY, broken);
    vi.mocked(callAgenticModel).mockReset().mockResolvedValue('tags: [x');
    expect(await fix('all')).toBe(1);
    expect(read(SUMMARY)).toBe(broken);
    expect(callAgenticModel).toHaveBeenCalledTimes(3);
  });

  it('repairs links without a model and keeps links to topics without a page', async () => {
    put('wiki/collections/persons/Ada Lovelace.md', goodCard.replaceAll('Deep Learning', 'Ada Lovelace').replace('Concept', 'Person'));
    const links = (...lines: string[]) => goodCard.replace('Text.', lines.join('\n'));
    put(CARD, links(
      '[Ada](../concepts/ada-lovelace.md#Life) and [[Ada_Lovelace|she]] in [Doc](Doc.md), [[Deep Learnings]].',
      '[Gone](Gone.md), [gone study](../../summaries/Study.md), [[New Topic]].',
      '`[x](no.md)` [web](https://example.com/a.md) [top](#top) ![img](no.png)',
      '| [cell](Cell.md) |'
    ));
    expect(await found()).toEqual([`links error ${CARD}`, `links warning ${CARD}`]);
    await fix('links');
    expect(callAgenticModel).not.toHaveBeenCalled();
    expect(preflightModelCheck).not.toHaveBeenCalled();
    expect(read(CARD)).toBe(links(
      '[Ada](../persons/Ada%20Lovelace.md#Life) and [she](../persons/Ada%20Lovelace.md) in [Doc](../../summaries/Doc.md), [Deep Learnings](Deep%20Learning.md).',
      '[[Gone]], [[summaries/Study|gone study]], [[New Topic]].',
      '`[x](no.md)` [web](https://example.com/a.md) [top](#top) ![img](no.png)',
      '| [[Cell\\|cell]] |'
    ));
    // The image is still missing, and the new wikilinks have no page yet
    expect(await found()).toEqual([`links error ${CARD}`, `links warning ${CARD}`]);
    const after = read(CARD);
    await fix('links');
    expect(read(CARD)).toBe(after);
  });

  it('does not guess between pages or turn a source link into a topic link', async () => {
    put('wiki/collections/persons/Mercury.md', goodCard.replaceAll('Deep Learning', 'Mercury'));
    put('wiki/collections/times/Mercury.md', goodCard.replaceAll('Deep Learning', 'Mercury'));
    const text = goodCard.replace('Text.', '[a](Mercury.md) [b](../../summaries/Deep%20Learning.md) [[mercury]]');
    put(CARD, text);
    await fix('links');
    expect(read(CARD)).toBe(text.replace('[a](Mercury.md)', '[[Mercury|a]]').replace('[b](../../summaries/Deep%20Learning.md)', '[[summaries/Deep Learning|b]]'));
  });

  it('accepts links with parentheses', async () => {
    put('wiki/summaries/Doc (2).md', goodSummary);
    put(CARD, goodCard.replace('Text.', '[a](../../summaries/Doc%20(2).md) [b](../../summaries/Doc%20%282%29.md) [c](</summaries/Doc (2).md>)'));
    expect(await lintVault(vault)).toEqual([]);
  });

  it('restores and corrects sources without a model, but keeps unknown ones', async () => {
    put(SUMMARY, goodSummary.replace(/sources:[^]*?assets:/, 'assets:'));
    put(CARD, goodCard.replace('/summaries/Doc.md', '/summaries/doc.md\n    title: doc\n  - resource: /summaries/Lost.md'));
    expect(await found()).toEqual([`sources warning ${SUMMARY}`, `sources error ${CARD}`]);
    expect(await fix('sources')).toBe(1);
    expect(callAgenticModel).not.toHaveBeenCalled();
    expect(parseFrontmatterFromString(read(SUMMARY)).sources).toEqual([{ resource: '/assets/20260101-000000/processed/doc.md', title: 'doc.md' }]);
    expect(parseFrontmatterFromString(read(CARD)).sources.map((s: any) => s.resource)).toEqual(['/summaries/Doc.md', '/summaries/Lost.md']);
    expect(await found()).toEqual([`sources error ${CARD}`]);
  });

  it('rejects unknown targets', () => {
    expect(() => createSelector(vault, ['yamls'])).toThrow("Unknown --fix target 'yamls'");
    expect(() => createSelector(vault, [vault])).toThrow('goes before --fix');
  });
});

describe('cutOffReason', () => {
  it.each(['Done.', '- A list item', '| a | b |', '[Link](x.md)', 'text\n\n---', '```\ncode\n```', '[[Wiki Link]]'])('accepts %j', (t) =>
    expect(cutOffReason(t)).toBeNull());
  it.each(['', '## Related', '```\ncode', 'one, two,', 'see [Li', 'see [Link](x', 'a **bold', 'Wettbewerbs-'])('reports %j', (t) =>
    expect(cutOffReason(t)).not.toBeNull());
});
