import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import YAML from 'yaml';
import {
  OKF_VERSION,
  buildBundleLinkIndex,
  convertWikilinks,
  encodeLinkPath,
  finalizeEntityCard,
  normalizeBundleLinks,
  toBundlePath,
} from '../core/okf.js';
import { rebuildFolderIndex, rebuildWikiRootIndex, parseFrontmatterFromString } from '../utils/fs-utils.js';
import { rewriteMarkdownLinks } from '../core/link-rewriter.js';
import { loadAndInjectSchemaProperties } from '../utils/schema-parser.js';

function write(root: string, rel: string, content: string) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

describe('OKF v0.3 helpers', () => {
  it('builds bundle-root paths and percent-encoded link paths', () => {
    expect(toBundlePath('wiki/assets/2026-01-01/a.pdf')).toBe('/assets/2026-01-01/a.pdf');
    expect(toBundlePath('summaries/x.md')).toBe('/summaries/x.md');
    expect(encodeLinkPath('../persons/Andrej Karpathy.md')).toBe('../persons/Andrej%20Karpathy.md');
    expect(encodeLinkPath('Doc (2).md')).toBe('Doc%20%282%29.md');
  });

  it('drops sources the model made up and keeps the order of the others', () => {
    const out = finalizeEntityCard('---\ntitle: X\nsources:\n  - resource: /summaries/Invented.md\n---\n# X', {
      entityName: 'X',
      schemaName: 'concepts',
      sources: ['a', 'b', 'a'].map((n) => ({ resource: `/summaries/${n}.md`, title: n })),
    });
    expect(parseFrontmatterFromString(out).sources.map((s: any) => s.resource)).toEqual(['/summaries/a.md', '/summaries/b.md']);
  });

  it('finalizes entity card frontmatter: generated, status, sources, unknown keys kept', () => {
    const text = `---
type: Concept
title: Deep Learning
status: published
generated:
  by: agentic-compiler
  at: whenever
sources:
  - resource: /summaries/Old.md
    title: Old
x-acme-owner: team:ml
---
# Deep Learning

Body`;
    const out = finalizeEntityCard(text, {
      entityName: 'Deep Learning',
      schemaName: 'concepts',
      sources: [
        { resource: '/summaries/Old.md', title: 'Old' },
        { resource: '/summaries/New.md', title: 'New' },
      ],
      at: '2026-12-04T10:00:00Z',
    });
    const fm = parseFrontmatterFromString(out);
    expect(fm.type).toBe('Concept');
    expect(fm.status).toBeUndefined();
    expect(fm.generated.at).toBe('2026-12-04T10:00:00Z');
    expect(fm.generated.by).toMatch(/^mycelium-mind\//);
    expect(fm.sources.map((s: any) => s.resource)).toEqual(['/summaries/Old.md', '/summaries/New.md']);
    expect(fm['x-acme-owner']).toBe('team:ml');
    expect(out).toContain('# Deep Learning\n\nBody');
  });

  it('adds frontmatter with a type when the model omitted it', () => {
    const out = finalizeEntityCard('# Alan Turing\n\nBody', {
      entityName: 'Alan Turing',
      schemaName: 'persons',
      sources: [],
    });
    const fm = parseFrontmatterFromString(out);
    expect(fm.type).toBe('Person');
    expect(fm.title).toBe('Alan Turing');
    expect(fm.sources).toBeUndefined();
  });

  it('injects OKF system keys into collection schemas', () => {
    const out = loadAndInjectSchemaProperties('$meta:\n  type: Schema\nrole: string # String | Optional | Role.\n');
    const parsed = YAML.parse(out);
    expect(parsed.$meta).toBeUndefined();
    expect(parsed.generated).toEqual({ by: 'string', at: '$TIMESTAMP' });
    expect(parsed.status).toBe('stable');
    expect(parsed.sources).toEqual([]);
    expect(out).toContain('absent means stable');
  });

  it('leaves unparseable frontmatter untouched', () => {
    const text = '---\nfoo: [unclosed\n---\nBody';
    expect(finalizeEntityCard(text, { entityName: 'X', schemaName: 'concepts', sources: [] })).toBe(text);
  });
});

describe('Wikilink conversion', () => {
  let wikiDir: string;

  beforeEach(() => {
    wikiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'okf-'));
    write(wikiDir, 'index.md', '---\nokf_version: "0.3"\n---\n# Home\n');
    write(wikiDir, 'collections/concepts/Deep Learning.md', '---\ntype: Concept\n---\nSee [[Andrej Karpathy|Karpathy]] and [[Missing Page]].\n');
    write(wikiDir, 'collections/persons/Andrej Karpathy.md', '---\ntype: Person\nrelationships:\n  - person: "[[Deep Learning]]"\n---\nWorks on [[Deep Learning#History]].\n\n```\n[[Deep Learning]]\n```\n\nInline `[[Deep Learning]]` stays.\n');
    write(wikiDir, 'overviews/timeline.md', '---\ntype: Overview\n---\n| [[Andrej Karpathy]] | x |\n| [[Deep Learning\\|DL]] | y |\n');
    write(wikiDir, 'assets/2026-01-01/sources/Deep Learning.md', 'raw [[Deep Learning]]');
  });

  afterEach(() => {
    fs.rmSync(wikiDir, { recursive: true, force: true });
  });

  it('converts resolvable wikilinks to relative, encoded Markdown links', () => {
    const index = buildBundleLinkIndex(wikiDir);
    const out = convertWikilinks('A [[Andrej Karpathy]] b [[Nope]] ![[Deep Learning]]', 'collections/concepts/Deep Learning.md', index);
    expect(out).toBe('A [Andrej Karpathy](../persons/Andrej%20Karpathy.md) b [[Nope]] ![[Deep Learning]]');
  });

  it('resolves ambiguous bare names to the entity card; qualified names reach other pages', () => {
    write(wikiDir, 'summaries/Andrej Karpathy.md', '---\ntype: Summary\n---\nBody');
    const index = buildBundleLinkIndex(wikiDir);
    const out = convertWikilinks('[[Andrej Karpathy]] / [[summaries/Andrej Karpathy|src]]', 'overviews/timeline.md', index);
    expect(out).toBe('[Andrej Karpathy](../collections/persons/Andrej%20Karpathy.md) / [src](../summaries/Andrej%20Karpathy.md)');
    // Same-folder page wins over the entity card
    expect(convertWikilinks('[[Andrej Karpathy]]', 'summaries/Other.md', index)).toBe('[Andrej Karpathy](Andrej%20Karpathy.md)');
    // A page never links to itself when another page has the same name
    expect(convertWikilinks('[[Andrej Karpathy]]', 'summaries/Andrej Karpathy.md', index)).toBe('[Andrej Karpathy](../collections/persons/Andrej%20Karpathy.md)');
  });

  it('rewrites bundle pages in place, skipping frontmatter, code and assets', () => {
    const changed = normalizeBundleLinks(wikiDir).sort();
    expect(changed).toEqual([
      'collections/concepts/Deep Learning.md',
      'collections/persons/Andrej Karpathy.md',
      'overviews/timeline.md',
    ]);

    const concept = fs.readFileSync(path.join(wikiDir, 'collections/concepts/Deep Learning.md'), 'utf8');
    expect(concept).toContain('[Karpathy](../persons/Andrej%20Karpathy.md)');
    expect(concept).toContain('[[Missing Page]]');

    const person = fs.readFileSync(path.join(wikiDir, 'collections/persons/Andrej Karpathy.md'), 'utf8');
    expect(person).toContain('person: "[[Deep Learning]]"');
    expect(person).toContain('[Deep Learning > History](../concepts/Deep%20Learning.md#History)');
    expect(person).toContain('```\n[[Deep Learning]]\n```');
    expect(person).toContain('Inline `[[Deep Learning]]` stays.');

    const overview = fs.readFileSync(path.join(wikiDir, 'overviews/timeline.md'), 'utf8');
    expect(overview).toContain('| [Andrej Karpathy](../collections/persons/Andrej%20Karpathy.md) | x |');
    expect(overview).toContain('| [DL](../collections/concepts/Deep%20Learning.md) | y |');

    expect(fs.readFileSync(path.join(wikiDir, 'assets/2026-01-01/sources/Deep Learning.md'), 'utf8')).toBe('raw [[Deep Learning]]');
    expect(normalizeBundleLinks(wikiDir)).toEqual([]);
  });

  it('publish rewriter resolves OKF links relative to the containing file', () => {
    const fileMap = {
      'andrej karpathy': 'collections/persons/Andrej Karpathy.md',
      'collections/persons/andrej karpathy': 'collections/persons/Andrej Karpathy.md',
    };
    const out = rewriteMarkdownLinks(
      '[K](../persons/Andrej%20Karpathy.md)',
      '/docs/collections/concepts/Deep Learning.md',
      '/docs',
      fileMap
    );
    expect(out).toBe('[K](../persons/Andrej Karpathy.md)');
    const withAnchor = rewriteMarkdownLinks(
      '[H](../persons/Andrej%20Karpathy.md#Early%20Life)',
      '/docs/collections/concepts/Deep Learning.md',
      '/docs',
      fileMap
    );
    expect(withAnchor).toBe('[H](../persons/Andrej Karpathy.md#early-life)');
  });
});

describe('OKF bundle indexes', () => {
  let wikiDir: string;

  beforeEach(() => {
    wikiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'okf-idx-'));
  });

  afterEach(() => {
    fs.rmSync(wikiDir, { recursive: true, force: true });
  });

  it('writes subdirectory indexes without frontmatter and with Markdown links', async () => {
    write(wikiDir, 'summaries/My Note.md', '---\ntype: Summary\ntitle: My Note Title\ndescription: About it.\n---\nBody');
    await rebuildFolderIndex(wikiDir, 'summaries', 'Summaries');
    const index = fs.readFileSync(path.join(wikiDir, 'summaries/index.md'), 'utf8');
    expect(index.startsWith('# Summaries Index')).toBe(true);
    expect(index).toContain('* [My Note Title](My%20Note.md) - About it.');
  });

  it('declares okf_version on the bundle-root index and keeps user keys', async () => {
    write(wikiDir, 'index.md', '---\ntype: Overview\ntimestamp: "2026-01-01T00:00:00Z"\nlicense: CC-BY-4.0\n---\n# Old\n');
    fs.mkdirSync(path.join(wikiDir, 'summaries'));
    await rebuildWikiRootIndex(wikiDir);
    const content = fs.readFileSync(path.join(wikiDir, 'index.md'), 'utf8');
    const fm = YAML.parse(content.split('---')[1]);
    expect(fm.okf_version).toBe(OKF_VERSION);
    expect(typeof fm.okf_version).toBe('string');
    expect(fm.license).toBe('CC-BY-4.0');
    expect(fm.type).toBeUndefined();
    expect(fm.timestamp).toBeUndefined();
    expect(content).toContain('- [Summaries](summaries/index.md)');
    expect(content).toContain('okf_version: "0.3"');
  });
});
