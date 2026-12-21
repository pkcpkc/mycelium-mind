import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applySourceEdits, readOrigin, sourceEdits, summaryPagePath, withOrigin } from '../core/sources.js';

const source = (name: string) => ({ resource: `/summaries/${name}.md`, title: name });
const page = (names: string[], rest = '') =>
  `---\ntitle: "X"\n${names.length ? 'sources:\n' : ''}${names.map((n) => `  - resource: /summaries/${n}.md\n    title: ${n}\n`).join('')}${rest}---\n# X\n`;

describe('origin of pages', () => {
  it('restores sources and assets the model dropped or invented, and keeps the rest as written', () => {
    const origin = readOrigin(page(['a', 'b'], 'assets:\n  - wiki/assets/x.pdf\n'));
    const fixed = withOrigin(page(['b', 'invented'], 'tags: [a, b]\n'), origin);
    expect(readOrigin(fixed)).toEqual(origin);
    expect(fixed).toContain('title: "X"');
    expect(fixed).toContain('tags: [a, b]');
    expect(withOrigin(page(['a']), readOrigin(page([])))).toBe(page([]));
  });

  it('leaves pages without frontmatter and unchanged pages alone', () => {
    expect(withOrigin('# Index', readOrigin(page(['a'])))).toBe('# Index');
    expect(withOrigin(page(['a']), null)).toBe(page(['a']));
    expect(withOrigin(page(['a']), readOrigin(page(['a'])))).toBe(page(['a']));
  });

  it('replays manual edits of sources on a page that was generated again', () => {
    const edits = sourceEdits(readOrigin(page(['a', 'b'])), readOrigin(page(['b', 'mine'])));
    expect(edits).toEqual({ added: [source('mine')], removed: ['/summaries/a.md'] });
    expect(applySourceEdits(readOrigin(page(['a', 'b', 'new'])), edits)!.sources).toEqual([source('b'), source('new'), source('mine')]);
    expect(sourceEdits(readOrigin(page(['a'])), readOrigin(page(['a'])))).toBeUndefined();
  });
});

describe('summaryPagePath', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-sources-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('replaces the summary of the same file, but not of another one with the same title', () => {
    const save = (asset: string) => {
      const file = summaryPagePath(dir, 'Annual: Report', [asset]);
      fs.writeFileSync(file, `---\nassets:\n  - ${asset}\n---\n# R\n`);
      return path.basename(file);
    };
    expect(save('wiki/assets/20260101-000000/processed/a.pdf')).toBe('Annual Report.md');
    expect(save('wiki/assets/20260101-000000/processed/b.pdf')).toBe('Annual Report (2).md');
    expect(save('wiki/assets/20260202-000000/processed/a.pdf')).toBe('Annual Report.md');
    expect(save('wiki/assets/20260202-000000/processed/b.pdf')).toBe('Annual Report (2).md');
  });
});
