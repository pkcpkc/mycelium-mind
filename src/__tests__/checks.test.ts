import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { validateAllPlugins } from '../commands/check-plugins.js';
import { initWiki } from '../commands/init.js';
import { lintWiki } from '../commands/lint.js';
import { applyDiffWithLLM } from '../commands/overrides.js';
import { resyncWiki } from '../commands/resync.js';
import { syncWiki } from '../commands/sync.js';
import { checkAndWarn, Level, loadCheck, loadMaxRedos, runCheck, validateChecks } from '../core/checks.js';
import { HookEvent, setHookSink } from '../core/hooks.js';
import { lintVault } from '../core/lint.js';
import { loadPendingEntities } from '../core/pending-entities.js';
import { callAgenticModel } from '../utils/openai-api.js';

vi.mock('child_process', () => ({ execSync: vi.fn(() => Buffer.from('')) }));
vi.mock('../utils/openai-api.js', () => ({
  preflightModelCheck: vi.fn(() => Promise.resolve()),
  isNonRecoverableError: vi.fn((e: any) => !!e.fatal),
  callAgenticModel: vi.fn(),
}));

const CARD = 'wiki/collections/concepts/Deep Learning.md';
const SUMMARY = 'wiki/summaries/Doc.md';
/** Fails pages containing BAD (redo) or ODD (warn). Uses TypeScript syntax on purpose. */
const CHECK = `import { Level, type Check } from './types.js';
const check: Check = ({ name, body }) => {
  const findings = [];
  if (body.includes('BAD')) findings.push({ level: Level.Redo, message: \`\${name} contains BAD\` });
  if (body.includes('ODD')) findings.push({ level: Level.Warn, message: 'Contains ODD' });
  return findings.length > 0 && findings;
};
export default check;`;

describe('page checks', () => {
  let dir: string;
  let vault: string;
  /** Texts the model returns for cards and summaries, in order; the last one repeats. */
  let cards: string[];
  let summaries: string[];
  const put = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(vault, file)), { recursive: true });
    fs.writeFileSync(path.join(vault, file), text);
  };
  const read = (file: string) => fs.readFileSync(path.join(vault, file), 'utf8');
  const calls = () => vi.mocked(callAgenticModel).mock.calls.map(([messages]) => messages);
  const next = (list: string[]) => (list.length > 1 ? list.shift()! : list[0]);
  const card = (text: string) => `---\ntype: Concept\ntitle: Deep Learning\ntags: [a]\nconcepts: []\n---\n# Deep Learning\n${text}`;
  const checkIssues = async () =>
    (await lintVault(vault)).filter((i) => i.category === 'checks').map((i) => `${i.severity} ${i.path}: ${i.message}`);

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-checks-'));
    vault = path.join(dir, 'vault');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    cards = ['Good.'];
    summaries = ['Good.'];
    vi.mocked(callAgenticModel).mockReset().mockImplementation(async (messages) => {
      const summary = messages[0].content.includes('Base Summary Extraction Prompt');
      if (summary) return `---\ntitle: Doc\ntags: [a]\nconcepts: [Deep Learning]\ntimes: []\n---\n# Doc\n${next(summaries)}`;
      return card(next(cards));
    });
    await initWiki(vault, { includeDefaults: true });
    put('inbox/doc.md', 'raw');
  });
  afterEach(() => {
    setHookSink(null);
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('loading', () => {
    it('creates the folder with types, which are not a check', async () => {
      expect(read('plugins/checks/types.d.ts')).toContain('export type Check');
      expect(await validateChecks(vault)).toEqual([]);
      expect(await loadCheck(vault, 'types')).toBeNull();
    });

    it('loads checks inside a CommonJS project, and keeps an own package.json', async () => {
      fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"commonjs"}');
      put('plugins/checks/concepts.ts', CHECK);
      expect(await validateChecks(vault)).toEqual([]);
      put('plugins/checks/package.json', '{"type":"module","private":true}');
      await initWiki(vault, { overwrite: false });
      expect(read('plugins/checks/package.json')).toContain('private');
    });

    it('finds .ts and .js checks by collection name and loads edited files again', async () => {
      put('plugins/checks/concepts.ts', CHECK);
      put('plugins/checks/summaries.js', "export default () => ({ level: 'warn', message: 'one' });");
      const page = { path: SUMMARY, text: '---\ntitle: Doc\n---\nBAD' };
      expect(await runCheck((await loadCheck(vault, 'concepts'))!, page)).toEqual([{ level: 'redo', message: 'Doc contains BAD' }]);
      expect(await runCheck((await loadCheck(vault))!, page)).toEqual([{ level: 'warn', message: 'one' }]);
      expect(await loadCheck(vault, 'persons')).toBeNull();
      put('plugins/checks/summaries.js', "export default () => ({ level: 'warn', message: 'changed' });");
      expect(await runCheck((await loadCheck(vault))!, page)).toEqual([{ level: 'warn', message: 'changed' }]);
    });

    it('reports check files that cannot be used, and stops before any model call', async () => {
      put('plugins/checks/unknown.ts', CHECK);
      put('plugins/checks/persons.ts', 'export const check = 1;');
      put('plugins/checks/concepts.ts', 'export default (');
      put('plugins/checks/summaries.ts', CHECK);
      put('plugins/checks/summaries.js', 'export default () => false;');
      const problems = (await validateChecks(vault)).map((p) => `${p.severity} ${p.path}`);
      expect(problems.sort()).toEqual([
        'error plugins/checks/concepts.ts',
        'error plugins/checks/persons.ts',
        'error plugins/checks/summaries.ts',
        'warning plugins/checks/unknown.ts',
      ]);
      await expect(validateAllPlugins(vault)).rejects.toThrow('cannot be loaded');
      await expect(syncWiki(vault, { pr: false })).rejects.toThrow('cannot be loaded');
      expect(callAgenticModel).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(vault, 'inbox/doc.md'))).toBe(true);
    });

    it('turns crashes, bad results and timeouts into warnings', async () => {
      const page = { path: SUMMARY, text: '---\ntitle: Doc\n---\nx' };
      const result = async (check: any) => (await runCheck(check, page)).map((f) => `${f.level} ${f.message}`);
      expect(await result(() => { throw new Error('boom'); })).toEqual(['warn The check crashed: boom']);
      expect(await result(() => [{ level: 'error', message: 'x' }])).toEqual([expect.stringContaining('warn The check crashed: It must return false or findings')]);
      expect(await result(() => undefined)).toEqual([expect.stringContaining('warn The check crashed: It must return false or findings')]);
      expect(await result(() => ({ level: Level.Redo, message: 'x', texts: 'y' }))).toEqual([expect.stringContaining('must be a list of strings')]);
      expect(await result(async () => false)).toEqual([]);
      expect(await result(() => ({ level: Level.Warn, message: 'x' }))).toEqual(['warn x']);
      vi.useFakeTimers();
      try {
        const slow = result(() => new Promise(() => {}));
        await vi.advanceTimersByTimeAsync(5_000);
        expect(await slow).toEqual(['warn The check crashed: No result after 5 s']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reads checks.max_redos', () => {
      expect(loadMaxRedos(vault)).toBe(1);
      put('config/config.yml', 'checks:\n  max_redos: 0\n');
      expect(loadMaxRedos(vault)).toBe(0);
      put('config/config.yml', 'checks:\n  max_redos: many\n');
      expect(loadMaxRedos(vault)).toBe(1);
    });
  });

  describe('sync and resync', () => {
    beforeEach(() => put('plugins/checks/concepts.ts', CHECK));

    it('asks the model once to correct a card, with its answer and the message', async () => {
      cards = ['BAD.', 'Better.'];
      const events: HookEvent[] = [];
      setHookSink((e) => events.push(e));
      await syncWiki(vault, { pr: false });
      expect(read(CARD)).toContain('Better.');
      expect(read(CARD)).toContain('/summaries/Doc.md');
      expect(calls()).toHaveLength(3);
      const redo = calls()[2];
      expect(redo.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
      expect(redo[1].content).toContain('### Source: Doc');
      expect(redo[2].content).toContain('BAD.');
      expect(redo[3].content).toContain('- Deep Learning contains BAD');
      expect(events.find((e) => e.type === 'entity.created')!.data.checks).toEqual({ findings: [], redos: 1 });
    });

    it('saves a card that still fails, does not queue it, and lint reports it', async () => {
      cards = ['BAD.'];
      await syncWiki(vault, { pr: false });
      expect(calls()).toHaveLength(3);
      expect(read(CARD)).toContain('BAD.');
      expect(loadPendingEntities(vault)).toEqual([]);
      expect(await checkIssues()).toEqual([`error ${CARD}: Deep Learning contains BAD`]);
      expect(await lintWiki(vault)).toBe(1);
      await syncWiki(vault, { pr: false });
      expect(calls()).toHaveLength(3);
    });

    it('does not ask the model for warnings, crashes or with max_redos 0', async () => {
      cards = ['ODD.'];
      await syncWiki(vault, { pr: false });
      expect(calls()).toHaveLength(2);
      expect(await checkIssues()).toEqual([`warning ${CARD}: Contains ODD`]);

      put('plugins/checks/concepts.ts', "export default () => { throw new Error('boom'); };");
      put('inbox/doc.md', 'raw');
      await syncWiki(vault, { pr: false });
      expect(calls()).toHaveLength(4);

      put('plugins/checks/concepts.ts', CHECK);
      put('config/config.yml', 'checks:\n  max_redos: 0\n');
      cards = ['BAD.'];
      put('inbox/doc.md', 'raw');
      await syncWiki(vault, { pr: false });
      expect(calls()).toHaveLength(6);
    });

    it('keeps the first version if the correction fails', async () => {
      cards = ['BAD first.'];
      const answer = vi.mocked(callAgenticModel).getMockImplementation()!;
      vi.mocked(callAgenticModel).mockImplementation(async (messages) => {
        if (messages.length === 4) throw new Error('timed out');
        return answer(messages);
      });
      await syncWiki(vault, { pr: false });
      expect(read(CARD)).toContain('BAD first.');
      expect(loadPendingEntities(vault)).toEqual([]);
    });

    it('corrects only the lines with named texts in new summaries and cards', async () => {
      const check = `import { Level } from './types.js';
export default ({ frontmatter, body }) => {
  const texts = (JSON.stringify(frontmatter) + body).match(/X[A-Z]+/g) ?? [];
  return texts.length > 0 && { level: Level.Redo, message: 'Wrong', texts };
};`;
      put('plugins/checks/concepts.ts', check);
      put('plugins/checks/summaries.ts', check);
      const answers = [
        '---\ntitle: Doc\ntags: [a]\nconcepts:\n  - Deep XAA\ntimes: []\n---\n# Doc\nThe XBB of law.',
        '- Deep Learning', 'The rule of law.',
        card('Text stays.\n\nThe XCC of cards.'), 'The end of cards.',
      ];
      vi.mocked(callAgenticModel).mockImplementation(async () => answers.shift()!);
      const events: HookEvent[] = [];
      setHookSink((e) => events.push(e));
      await syncWiki(vault, { pr: false });
      expect(answers).toEqual([]);
      expect(read(SUMMARY)).toContain('- Deep Learning');
      expect(read(SUMMARY)).toContain('The rule of law.');
      // The card is compiled under the corrected name
      expect(read(CARD)).toContain('Text stays.\n\nThe end of cards.');
      expect(events.find((e) => e.type === 'summary.created')!.data.checks).toEqual({ findings: [], redos: 2 });
    });

    it('does not correct lines with max_redos 0', async () => {
      put('config/config.yml', 'checks:\n  max_redos: 0\n');
      put('plugins/checks/concepts.ts', "export default ({ body }) => body.includes('BAD') && { level: 'redo', message: 'x', texts: ['BAD'] };");
      cards = ['BAD.'];
      await syncWiki(vault, { pr: false });
      expect(calls()).toHaveLength(2);
      expect(read(CARD)).toContain('BAD.');
    });

    it('checks summaries before their cards are compiled, also in resync', async () => {
      put('plugins/checks/summaries.ts', CHECK);
      summaries = ['BAD.', 'Better.'];
      await syncWiki(vault, { pr: false });
      expect(read(SUMMARY)).toContain('Better.');
      expect(calls()[2].at(-1)!.content).toContain('Better.');
      summaries = ['BAD.', 'Again better.'];
      await resyncWiki(vault, { pr: false });
      expect(read(SUMMARY)).toContain('Again better.');
    });

    it('checks only the last part of a card', async () => {
      put('config/config.yml', 'ingestion:\n  max_summaries_per_entity: 1\n  concurrency: 1\n');
      put('inbox/doc2.md', 'raw');
      const titles = ['Doc', 'Doc2'];
      vi.mocked(callAgenticModel).mockImplementation(async (messages) =>
        messages[0].content.includes('Base Summary Extraction Prompt')
          ? `---\ntitle: ${titles.shift()}\nconcepts: [Deep Learning]\n---\n# Doc\nText.`
          : card(next(cards)));
      cards = ['BAD part 1.', 'Good part 2.'];
      await syncWiki(vault, { pr: false });
      expect(calls()).toHaveLength(4);
      expect(read(CARD)).toContain('Good part 2.');
    });
  });

  describe('manual edits', () => {
    it('only warns', async () => {
      put('plugins/checks/concepts.ts', CHECK);
      const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(callAgenticModel).mockResolvedValue(card('BAD edit.'));
      const text = await applyDiffWithLLM(card('x'), 'diff', CARD);
      await checkAndWarn(vault, CARD, text);
      expect(callAgenticModel).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls.flat().join('\n')).toContain('Deep Learning contains BAD');
    });
  });

  describe('lint --fix', () => {
    const saved = (text: string) => card(text).replace('concepts: []', 'concepts: []\nsources:\n  - resource: /summaries/Doc.md\n    title: Doc');
    const fix = (...targets: string[]) => lintWiki(vault, { fix: targets, pr: false });
    /** Adds the summary the card was made from, so that only the check fails. */
    const putSource = () => {
      const file = 'assets/20260101-000000/processed/source.md';
      put(`wiki/${file}`, 'raw');
      put(SUMMARY, `---\ntype: Summary\ntitle: Doc\ntags: [a]\nconcepts: [Deep Learning]\ntimes: []\nsources:\n  - resource: /${file}\nassets:\n  - wiki/${file}\n---\n# Doc\nText.`);
    };
    beforeEach(() => {
      fs.rmSync(path.join(vault, 'inbox/doc.md'));
      put('plugins/checks/concepts.ts', CHECK);
      put(CARD, saved('BAD.'));
    });

    it.each(['checks', 'all', CARD])('corrects a failing page in one call with target %s', async (target) => {
      putSource();
      cards = ['Corrected text.'];
      expect(await fix(target)).toBe(0);
      expect(calls()).toHaveLength(1);
      expect(calls()[0][1].content).toContain('Deep Learning contains BAD');
      expect(calls()[0][1].content).not.toContain('/summaries/Doc.md');
      expect(read(CARD)).toContain('Corrected text.');
      expect(read(CARD)).toContain('/summaries/Doc.md');
    });

    it('sends the newest source summaries of a card', async () => {
      put('config/config.yml', 'ingestion:\n  max_summaries_per_entity: 1\n');
      put(SUMMARY, '---\ntitle: Doc\n---\nOld facts.');
      put('wiki/summaries/Doc2.md', '---\ntitle: Doc2\n---\nNew facts.');
      put(CARD, read(CARD).replace('    title: Doc\n', '    title: Doc\n  - resource: /summaries/Doc2.md\n    title: Doc2\n'));
      await fix(CARD);
      const prompt = calls()[0][1].content;
      expect(prompt).toContain('New facts.');
      expect(prompt).not.toContain('Old facts.');
      expect(prompt).toContain('BAD.');
      expect(prompt).toContain('- Deep Learning contains BAD');
      expect(read(CARD)).toContain('/summaries/Doc.md');
    });

    it('leaves the page unchanged if it still fails or gets much shorter', async () => {
      const before = saved(`BAD. ${'word '.repeat(50)}`);
      put(CARD, before);
      cards = [`BAD. ${'other '.repeat(50)}`, 'Short.'];
      expect(await fix('checks')).toBe(1);
      expect(calls()).toHaveLength(3);
      expect(calls()[2][1].content).toContain('previous answer was rejected: The model returned a much shorter page');
      expect(read(CARD)).toBe(before);
    });

    it('asks again after a rejected answer', async () => {
      put(CARD, saved(`BAD. ${'word '.repeat(50)}`));
      cards = ['Short.', `Fixed. ${'word '.repeat(50)}`];
      expect(await fix('checks')).toBe(0);
      expect(calls()).toHaveLength(2);
      expect(read(CARD)).toContain('Fixed.');
    });

    it('checks cards again after they were compiled, also if the target names only their summary', async () => {
      put(CARD, saved('Good.').replace('/summaries/Doc.md', '/summaries/Other.md'));
      put('plugins/checks/summaries.ts', CHECK);
      put(SUMMARY, '---\ntype: Summary\ntitle: Doc\ntags: [a]\nconcepts: [Deep Learning]\ntimes: []\n---\n# Doc\nBAD.');
      const answers = [
        '---\ntitle: Doc\ntags: [a]\nconcepts: [Deep Learning]\ntimes: []\n---\n# Doc\nFixed.',
        card('BAD compiled.'), card('BAD again.'), card('Repaired card.'),
      ];
      vi.mocked(callAgenticModel).mockImplementation(async () => answers.shift()!);
      expect(await fix(SUMMARY)).toBe(0);
      expect(answers).toEqual([]);
      expect(read(CARD)).toContain('Repaired card.');
    });

    describe('with texts', () => {
      /** Names every word in capitals that starts with X. */
      const TEXTS_CHECK = `import { Level } from './types.js';
export default ({ frontmatter, body }) => {
  const texts = [...new Set((JSON.stringify(frontmatter) + body).match(/X[A-Z]+/g) ?? [])];
  const findings = texts.length > 0 ? [{ level: Level.Redo, message: 'Wrong: ' + texts.join(', '), texts }] : [];
  if (body.includes('NOPART')) findings.push({ level: Level.Redo, message: 'Part missing' });
  return findings.length > 0 && findings;
};`;
      const answer = (...answers: string[]) =>
        vi.mocked(callAgenticModel).mockImplementation(async () => (answers.length > 1 ? answers.shift()! : answers[0]));
      beforeEach(() => put('plugins/checks/concepts.ts', TEXTS_CHECK));

      it('sends and changes only the affected lines', async () => {
        const before = saved('First line stays.\n  - The XAA of law.\nLast line.').replace('tags: [a]', 'tags:\n  - XBB law');
        put(CARD, before);
        put(SUMMARY, '---\ntitle: Doc\n---\nUnrelated paragraph.\n\nThe first principle of stays.');
        answer('- basic law', '- The rule of law.');
        expect(await fix('checks')).toBe(0);
        expect(calls()).toHaveLength(2);
        expect(calls()[1][1].content).toContain('Line to correct:\n  - The XAA of law.');
        expect(read(CARD)).toBe(before.replace('XBB law', 'basic law').replace('The XAA of', 'The rule of'));
      });

      it('rejects answers that change something else, says why, and gives up after 3', async () => {
        put(CARD, saved('A long sentence about the XAA of some law from 1990.'));
        const before = read(CARD);
        answer('Another long sentence about the rule of some law from 1990.', 'A long sentence about the rule of some law from 1991.', 'A long sentence about the XCC of some law from 1990.');
        expect(await fix('checks')).toBe(1);
        expect(calls()).toHaveLength(3);
        expect(calls()[1][1].content).toContain('rejected: other words of the line were changed');
        expect(calls()[2][1].content).toContain('rejected: numbers were changed');
        expect(read(CARD)).toBe(before);
      });

      it('keeps the lines and words that were corrected', async () => {
        put(CARD, saved('One XAA here and then one XBB there.\n\nOther XCC line.'));
        answer('One rule here and then one XBB there.', 'One rule here and then one XBB there.', 'One rule here and then one XBB there.', 'Other good line.');
        expect(await fix('checks')).toBe(1);
        expect(calls()).toHaveLength(4);
        expect(read(CARD)).toContain('One rule here and then one XBB there.\n\nOther good line.');
      });

      it('writes the whole page again only for other findings, then corrects its lines', async () => {
        put(CARD, saved('NOPART XAA end.'));
        answer(card('With part XAA end.'), 'With part rule end.');
        expect(await fix('checks')).toBe(0);
        expect(calls().map((m) => m[0].content.includes('single lines'))).toEqual([false, true]);
        expect(read(CARD)).toContain('With part rule end.');
      });

      it('does not ask the model about fields written by mm', async () => {
        put(CARD, saved('Good.').replace('title: Doc', 'title: XAA'));
        const before = read(CARD);
        expect(await fix('checks')).toBe(1);
        expect(callAgenticModel).not.toHaveBeenCalled();
        expect(read(CARD)).toBe(before);
      });
    });

    it('does not touch warnings, other categories or pages with saved manual edits', async () => {
      await fix('yaml');
      put('wiki/assets/overrides/20260101-000000/overrides.json', JSON.stringify([{ file: CARD, diff: 'x' }]));
      await fix('checks');
      fs.rmSync(path.join(vault, 'wiki/assets/overrides'), { recursive: true });
      put(CARD, saved('ODD.'));
      await fix('all');
      expect(callAgenticModel).not.toHaveBeenCalled();
    });

    it('corrects a failing summary and keeps its title and source files', async () => {
      const asset = 'wiki/assets/20260101-000000/processed/doc.md';
      put(asset, 'Text of the original.');
      put(CARD, saved('Good.'));
      put('plugins/checks/summaries.ts', CHECK);
      put(SUMMARY, `---\ntype: Summary\ntitle: Doc\ntags: [a]\nconcepts: [Deep Learning]\ntimes: []\nassets:\n  - ${asset}\n---\n# Doc\nBAD.`);
      vi.mocked(callAgenticModel).mockResolvedValue('---\ntitle: Other\ntags: [b]\nconcepts: [Deep Learning]\ntimes: []\n---\n# Doc\nFixed.');
      expect(await fix('checks')).toBe(0);
      expect(calls()[0][1].content).toContain('Text of the original.');
      expect(read(SUMMARY)).toMatch(/title: Doc\n/);
      expect(read(SUMMARY)).toContain(asset);
      expect(read(SUMMARY)).toContain('Fixed.');
    });

    it('reports a broken check file as an error that --fix cannot repair', async () => {
      putSource();
      put('plugins/checks/concepts.ts', 'export default 1;');
      expect(await checkIssues()).toEqual([expect.stringMatching(/^error plugins\/checks\/concepts\.ts: The check cannot be loaded/)]);
      vi.mocked(console.log).mockClear();
      await lintWiki(vault);
      expect(vi.mocked(console.log).mock.calls.flat().join('\n')).not.toContain('Fix them with');
      expect(await fix('all')).toBe(1);
      expect(callAgenticModel).not.toHaveBeenCalled();
    });
  });
});
