import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildSpec, cliProblems, runCli, specText } from 'openapi-cli-kit';
import { installSkill } from '../commands/skill.js';
import { withinEdits } from '../core/wiki-search.js';
import { wikiCliEntry } from '../wiki-cli/entry.js';

let tmp: string;
let vault: string;

function write(rel: string, content: string) {
  const full = path.join(vault, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

async function run(argv: string[], options: { cwd?: string; env?: Record<string, string> } = {}) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(buildSpec(wikiCliEntry.def), wikiCliEntry.handlers(), argv, {
    stdout: t => (stdout += t),
    stderr: t => (stderr += t),
    readStdin: async () => null,
    cwd: options.cwd ?? vault,
    env: options.env ?? {},
  });
  return { code, stdout, stderr };
}
const json = async (...argv: string[]) => {
  const { code, stdout, stderr } = await run([...argv, '--json']);
  expect(stderr).toBe('');
  expect(code).toBe(0);
  return JSON.parse(stdout);
};
const paths = (rows: { path: string }[]) => rows.map(r => r.path);

const ADA = 'collections/persons/Ada Lovelace.md';
const ENGINE = 'collections/concepts/Analytical Engine (1837).md';
const DEBT = 'collections/concepts/Sovereign Debt.md';
const MUELLER = 'collections/persons/Jörg Müller.md';

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-wiki-'));
  vault = path.join(tmp, 'vault');
  write('wiki/index.md', '---\nokf_version: "0.3"\ntitle: Test Wiki\n---\n# Test Wiki\n\n- [Ada](collections/persons/Ada%20Lovelace.md)\n');
  write('wiki/tags.md', '# Tags\n\nengine engine engine\n');
  write('wiki/collections/concepts/index.md', '# Concepts Index\n\n* [Sovereign Debt](Sovereign%20Debt.md)\n');
  write('wiki/collections/concepts/concepts-cloud.md', '---\ntitle: Concepts cloud\n---\nengine\n');
  write('wiki/assets/2026-01-01/ada.md', '# Transcript\n\nzanzibar\n');
  write(`wiki/${ADA}`, `---
type: Person
title: Ada Lovelace
aliases: [Countess of Lovelace]
description: Mathematician and writer
tags: [computing, history]
sources:
  - resource: /summaries/Ada Lovelace.md
    title: Ada Lovelace
---
# Ada Lovelace

## Biography

Born in London. She wrote about the [Analytical Engine](../concepts/Analytical%20Engine%20(1837).md#design).

### Early years

Taught mathematics at home.

## Legacy

A language is named after her. See [[Charles Babbage]], [the web](https://example.com/page.md) and \`[[Not A Link]]\`.
Notes: [transcript](../../assets/2026-01-01/ada.md)

\`\`\`text
# Not a heading
[[Also Not A Link]]
\`\`\`
`);
  write(`wiki/${ENGINE}`, `---
type: Concept
title: Analytical Engine (1837)
tags: [computing]
related: "[[collections/persons/Ada Lovelace]]"
---
# Analytical Engine

A mechanical general-purpose computer with a store and a mill.
`);
  write(`wiki/${DEBT}`, '---\ntype: Concept\ntitle: Sovereign Debt\nstatus: draft\ntags: economics\n---\n# Sovereign Debt\n\nBonds of a state. The interest rate drives policy.\n\nRatings agencies publish ratings.\n');
  write(`wiki/${MUELLER}`, '---\ntype: Person\ntitle: Jörg Müller\n---\n# Jörg Müller\n\nEconomist. Policy matters; the rate of interest does too. A sovereign mention of debt.\n');
  write('wiki/summaries/Ada Lovelace.md', '---\ntype: Summary\ntitle: Ada Lovelace\n---\n# Summary\n\nLetters about the engine.\n');
  write('wiki/summaries/Broken.md', '---\ntitle: "unclosed\ntags: [a\n---\n# Broken\n\nStill searchable platypus.\n');
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('mm-wiki contract', () => {
  it('has a clean spec, a handler per command, a current reference and valid skill examples', () => {
    // The spec file is a build output: check against one written here, so the test needs no build
    const specFile = path.join(tmp, 'mm-wiki.openapi.json');
    fs.writeFileSync(specFile, specText(wikiCliEntry.def));
    expect(cliProblems({ ...wikiCliEntry, specFile })).toEqual([]);
  });

  it('only has read-only commands', () => {
    expect(new Set(wikiCliEntry.def.ops.map(o => o.method))).toEqual(new Set(['get']));
  });
});

describe('mm-wiki search', () => {
  it('ranks a title match over mentions in the text', async () => {
    const result = await json('search', 'sovereign debt');
    expect(paths(result.results)).toEqual([DEBT, MUELLER]);
    expect(result.results[0]).toMatchObject({ status: 'draft', category: 'concepts', matched: ['sovereign', 'debt'] });
  });

  it('ignores case and accents, and finds prefixes and typos', async () => {
    expect(paths((await json('search', 'JORG muller')).results)[0]).toBe(MUELLER);
    expect(paths((await json('search', 'econom')).results)).toEqual([DEBT, MUELLER]);
    expect(paths((await json('search', 'Lovelcae')).results)[0]).toContain('Ada Lovelace');
    expect((await json('search', 'xylophone')).results).toEqual([]);
  });

  it('keeps quoted words together', async () => {
    expect(paths((await json('search', '"interest rate" policy')).results)).toEqual([DEBT]);
    expect((await json('search', 'interest rate policy')).total).toBe(2);
  });

  it('gives the passage and its section', async () => {
    const [hit] = (await json('search', 'taught home', '--category', 'persons')).results;
    expect(hit).toMatchObject({ path: ADA, heading: 'Early years', snippet: 'Taught mathematics at home.' });
  });

  it('leaves out navigation pages and assets, but not pages with broken frontmatter', async () => {
    const found = paths((await json('search', 'engine')).results);
    expect(found).not.toContain('tags.md');
    expect(found).not.toContain('collections/concepts/concepts-cloud.md');
    expect((await json('search', 'zanzibar')).total).toBe(0);
    expect(paths((await json('search', 'platypus')).results)).toEqual(['summaries/Broken.md']);
  });

  it('filters and limits', async () => {
    expect((await json('search', 'ada', '--type', 'summary')).results[0].path).toBe('summaries/Ada Lovelace.md');
    const limited = await json('search', 'ada engine', '--limit', '1');
    expect(limited.results).toHaveLength(1);
    expect(limited.total).toBeGreaterThan(1);
  });

  it('refuses a query without words', async () => {
    expect((await run(['search', '?!'])).code).toBe(1);
  });
});

describe('mm-wiki get', () => {
  it('finds a page by path, title and alias', async () => {
    for (const ref of [ADA, `wiki/${ADA}`, `/${ADA}`, 'countess of lovelace']) {
      expect((await json('get', ref)).path).toBe(ADA);
    }
    expect((await json('get', 'jorg muller')).path).toBe(MUELLER);
  });

  it('lists the candidates of an ambiguous name', async () => {
    const { code, stderr } = await run(['get', 'Ada Lovelace', '--json']);
    expect(code).toBe(3);
    expect(JSON.parse(stderr).hint).toContain(ADA);
    expect(JSON.parse(stderr).hint).toContain('summaries/Ada Lovelace.md');
  });

  it('suggests pages for an unknown name', async () => {
    const { code, stderr } = await run(['get', 'Sovereign Dept']);
    expect(code).toBe(2);
    expect(stderr).toContain(DEBT);
  });

  it('cuts out a section with its subsections, ignoring # in code', async () => {
    const { content, headings } = await json('get', ADA, '--section', 'biography');
    expect(content).toContain('### Early years');
    expect(content).not.toContain('Legacy');
    expect(headings).toEqual(['Ada Lovelace', 'Biography', 'Early years', 'Legacy']);
    expect((await run(['get', ADA, '--section', 'Nope'])).code).toBe(2);
  });

  it('reads nothing outside the wiki', async () => {
    write('secret.md', 'secret');
    for (const ref of ['../secret.md', '../secret', path.join(vault, 'secret.md')]) {
      const { code, stdout } = await run(['get', ref]);
      expect(code).toBe(2);
      expect(stdout).toBe('');
    }
  });
});

describe('mm-wiki list, categories, links, similar and stats', () => {
  it('lists and counts', async () => {
    expect(paths((await json('list', '--tag', 'Economics')).pages)).toEqual([DEBT]);
    expect(paths((await json('list', '--status', 'draft')).pages)).toEqual([DEBT]);
    const { categories, tags } = await json('categories');
    expect(categories).toContainEqual({ name: 'persons', pages: 2 });
    expect(tags[0]).toEqual({ name: 'computing', pages: 2 });
  });

  it('follows Markdown links, wikilinks, properties and sources', async () => {
    const ada = await json('links', ADA);
    expect(ada.outgoing).toEqual([
      { path: ENGINE, title: 'Analytical Engine (1837)', kind: 'link' },
      { path: 'summaries/Ada Lovelace.md', title: 'Ada Lovelace', kind: 'source' },
    ]);
    expect(paths(ada.incoming)).toEqual([ENGINE]);
    expect(ada.missing).toEqual(['Charles Babbage']);
  });

  it('relates pages, with reasons', async () => {
    const { results } = await json('similar', ADA);
    expect(results[0].path).toBe(ENGINE);
    expect(results[0].reasons).toEqual(expect.arrayContaining(['linked', 'tags: computing']));
  });

  it('reports missing pages and unreadable frontmatter', async () => {
    const stats = await json('stats');
    expect(stats.pages).toBe(6);
    expect(stats.mostWanted).toEqual([{ target: 'Charles Babbage', pages: 1 }]);
    expect(paths(stats.unreadable)).toEqual(['summaries/Broken.md']);
  });
});

describe('mm-wiki vault', () => {
  it('uses --vault, MM_VAULT, or the nearest vault above', async () => {
    const env = { MM_VAULT: vault };
    expect((await run(['stats'], { cwd: path.join(vault, 'wiki', 'summaries') })).code).toBe(0);
    expect((await run(['stats'], { cwd: tmp, env })).code).toBe(0);
    expect((await run(['stats', '--vault', 'vault'], { cwd: tmp })).code).toBe(0);
    expect((await run(['stats'], { cwd: tmp })).code).toBe(1);
    expect((await run(['stats', '--vault', 'nope'], { cwd: tmp, env })).code).toBe(1);
  });
});

describe('mm-wiki skill', () => {
  it('installs once, and again only with force', () => {
    const target = installSkill(vault);
    expect(target).toBe(path.join(vault, '.agents', 'skills', 'mm-wiki'));
    expect(fs.existsSync(path.join(target, 'references', 'commands.md'))).toBe(true);
    expect(() => installSkill(vault)).toThrow('--force');
    expect(installSkill(vault, { force: true })).toBe(target);
    expect(installSkill(vault, { dir: '.claude/skills' })).toBe(path.join(vault, '.claude', 'skills', 'mm-wiki'));
  });

  it.skipIf(process.platform === 'win32')('the launcher finds the binary, passes arguments on and defaults to its own vault', () => {
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'mm-wiki'), '#!/bin/sh\necho "$MM_VAULT|$1|$2"\nexit 3\n', { mode: 0o755 });
    const launcher = path.join(installSkill(vault, { force: true }), 'scripts', 'mm-wiki.mjs');
    const call = (PATH: string) => spawnSync(process.execPath, [launcher, 'search', 'a "b" $c'], { cwd: tmp, env: { PATH }, encoding: 'utf8' });
    const found = call(`${bin}:/bin:/usr/bin`);
    expect(found.stdout.trim()).toBe(`${fs.realpathSync(vault)}|search|a "b" $c`);
    expect(found.status).toBe(3);
    const missing = call('/nonexistent');
    expect(missing.status).toBe(4);
    expect(missing.stderr).toContain('not installed');
  });
});

it('counts edits, with swapped neighbours as one', () => {
  expect(withinEdits('lovelace', 'lovelcae', 1)).toBe(true);
  expect(withinEdits('debt', 'dept', 1)).toBe(true);
  expect(withinEdits('engine', 'angina', 1)).toBe(false);
});
