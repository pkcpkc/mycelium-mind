import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect } from 'vitest';
import { countProblems, Level } from '../core/checks.js';
import { damagedLines, lineContext, loadStrayWords, passages, rejectReason } from '../core/line-fix.js';

describe('line corrections', () => {
  it.each([
    ['eines对应的 Urteils liegt', 'eines entsprechenden Urteils liegt', ['对应的']],
    ['Der Streit对象 ist klar.', 'Der Streitgegenstand ist klar.', ['对象']],
    ['Die Ferne交通störung gilt.', 'Die Fernverkehrsstörung gilt.', ['交通']],
    ['- [保险](../laws/VVG.md) nach § 5', '- [Versicherung](../laws/VVG.md) nach § 5', ['保险']],
    ['| 法 | a (b) |', '| Recht | a (b) |', ['法']],
  ])('accepts %s -> %s', (old, next, texts) => expect(rejectReason(old, next, texts)).toBeNull());

  it.each([
    ['Der Streit对象 ist klar.', 'Der Gegenstand ist klar.', '"Streit" is missing'],
    ['Die 对象fallbestimmung gilt.', 'Die Versicherung gilt.', '"fallbestimmung" is missing'],
    ['- Das 对象 gilt', 'Das Objekt gilt', 'start of the line'],
    ['concepts: 对象', 'konzepte: Objekt', 'start of the line'],
    ['Nach § 5 gilt das 对象.', 'Nach § 6 gilt das Objekt.', 'numbers'],
    ['Das 对象 [Gesetz](../a.md) gilt', 'Das Objekt [Gesetz](../b.md) gilt', 'link target'],
    ['Das 对象 **gilt** hier', 'Das Objekt gilt hier', 'number of **'],
    ['Das 对象 gilt hier und auch dort.', 'Das Objekt gilt hier und dort.', 'other words'],
    ['Das 对象 gilt.', 'Das Objekt, also eine Sache oder ein Ding im Sinne des Rechts, gilt.', 'other words'],
    ['Das 对象 gilt.', 'Das Objekt\ngilt.', 'more than one line'],
    ['Das 对象 gilt.', ' ', 'empty'],
  ])('rejects %s -> %s', (old, next, reason) => expect(rejectReason(old, next, ['对象'])).toContain(reason));

  it('lets stray words change, but nothing else', () => {
    const stray = (word: string) => ['playing', 'although', 'against'].includes(word);
    const old = 'Die Anordnung playing hier eine zentrale Rolle für den Beweis对象 im Prozess (against alle).';
    const reason = (next: string) => rejectReason(old, next, ['对象'], stray);
    expect(reason('Die Anordnung spielt hier eine zentrale Rolle für den Beweisgegenstand im Prozess (gegen alle).')).toBeNull();
    expect(reason(old.replace('对象', 'gegenstand'))).toBeNull();
    expect(reason('Die Anordnung hier eine zentrale Rolle für den Beweisgegenstand im Prozess (gegen alle).')).toContain('other words');
    expect(reason('Die Anordnung spielt hier eine große Rolle für den Beweisgegenstand im Prozess (gegen alle).')).toBe(
      'other words of the line were changed: "zentrale" -> "große"'
    );
  });

  it('finds stray words with the archived files, if there is enough text', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-words-'));
    try {
      expect(loadStrayWords(root)).toBeNull();
      const dir = path.join(root, 'wiki/assets/20260101-000000/processed');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'a.md'), 'Das Gericht, '.repeat(10));
      expect(loadStrayWords(root)).toBeNull();
      fs.writeFileSync(path.join(dir, 'b.md'), `${'Das Gericht, Übernahme der Schuld '.repeat(50_000)} although Kiel`);
      const isStray = loadStrayWords(root)!;
      const found = ['gericht', 'kiel', 'schuldübernahme', 'gerichtsschuld', 'although', 'from', 'playing', 'schuldperformance'].filter(isStray);
      expect(found).toEqual(['although', 'from', 'playing', 'schuldperformance']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('finds editable lines, and Latin texts only as whole words', () => {
    const page = '---\ntitle: 法\ntags:\n  - 法\nsources:\n  - title: 法\n---\n# X\nthe 法\ntheory';
    expect(damagedLines(page, ['法'])).toEqual([3, 8]);
    expect(damagedLines(page, ['the'])).toEqual([8]);
    expect(damagedLines(page, [])).toEqual([]);
  });

  it('shows the whole field, or the heading and the paragraphs around a line', () => {
    const lines = [
      '---', 'title: X', 'summary: A long text', '  that is 对象 and', '  goes on.', 'tags:', '  - a', '  - 对', '---',
      '# X', '', '## Part', '', 'First.', '', 'Second.', '', 'Third 对象.', '', '', 'Fourth.', '', 'Fifth.',
    ];
    const field = lineContext(lines, 3);
    expect(field).toMatch(/^# X\n/);
    expect(field).toContain('\nsummary: A long text\n[line to correct]\n  goes on.');
    expect(field).not.toContain('tags');
    expect(lineContext(lines, 2)).toContain(':\n[line to correct]\n  that is');
    expect(lineContext(lines, 7)).toMatch(/tags:\n {2}- a\n\[line to correct\]$/);
    expect(lineContext(lines, 17)).toBe('# X\n\n## Part\n\nSecond.\n\n[line to correct]\n\nFourth.');
    expect(lineContext(lines, 13)).toBe('# X\n\n## Part\n\n[line to correct]\n\nSecond.');
    expect(lineContext(lines, 9)).toBe('[line to correct]\n\n## Part'.replace(/^/, '# X\n\n'));
  });

  it('counts wrong texts, and findings without texts on the page', () => {
    const redo = (texts?: string[]) => ({ level: Level.Redo, message: 'x', texts });
    expect(countProblems('法 a 法\n对应 对', [redo(['法', '对', '对应']), redo(), redo(['missing'])])).toBe(6);
    expect(countProblems('法', [{ level: Level.Warn, message: 'x', texts: ['法'] }])).toBe(0);
  });

  it('selects matching passages without wrong texts', () => {
    const sources = 'Nothing here.\nDas Gericht prüft den Vertrag.\nGericht und Vertrag und 对象.\nDas Gericht.';
    expect(passages(sources, 'Das Gericht nennt 对象 im Vertrag', ['对象'])).toBe('Das Gericht prüft den Vertrag.\nDas Gericht.');
  });
});
