/**
 * Read-only search over a vault's compiled `wiki/` folder. Pages are read from disk on every
 * call: no index files, embeddings, server or LLM. Backs the `mm-wiki` CLI (`src/wiki-cli/`).
 */
import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import { buildBundleLinkIndex, resolveWikilinkTarget, splitFrontmatter } from './okf.js';

export interface WikiPage {
  /** Path relative to `wiki/`, with `/` separators. */
  path: string;
  title: string;
  /** Collection name for entity cards, otherwise the top-level folder (`summaries`, `overviews`). */
  category: string;
  type: string;
  description: string;
  status: string;
  tags: string[];
  aliases: string[];
  sources: { resource: string; title: string }[];
  /** Raw frontmatter YAML, kept for wikilinks in custom properties. */
  yaml: string;
  body: string;
  /** Generated navigation (indexes, tag page, clouds, graphics): readable, but not searched. */
  navigation: boolean;
  /** Why the frontmatter could not be read, if so. */
  problem?: string;
}

export interface Wiki {
  dir: string;
  pages: WikiPage[];
  byPath: Map<string, WikiPage>;
  linkIndex: Map<string, string[]>;
}

export interface PageFilter {
  category?: string;
  type?: string;
  tag?: string;
  status?: string;
}

export interface SearchHit {
  page: WikiPage;
  score: number;
  heading: string;
  snippet: string;
  matched: string[];
}

export interface PageLink {
  path: string;
  title: string;
  kind: 'link' | 'source';
}

const strings = (value: unknown): string[] =>
  (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value])
    .filter(v => ['string', 'number', 'boolean'].includes(typeof v))
    .map(v => String(v).trim())
    .filter(Boolean);

const text = (value: unknown): string => strings(value)[0] ?? '';

function isNavigation(rel: string): boolean {
  const name = path.posix.basename(rel);
  const folder = path.posix.basename(path.posix.dirname(rel));
  return (
    name === 'index.md' ||
    rel === 'tags.md' ||
    (rel.startsWith('collections/') && (name === `${folder}-cloud.md` || name === `${folder}-cloud-fullscreen.md`)) ||
    (rel.startsWith('overviews/') && name.endsWith('-graphic.md'))
  );
}

export function parsePage(rel: string, content: string): WikiPage {
  const { yaml, body } = splitFrontmatter(content.replace(/^\uFEFF/, ''));
  let fm: Record<string, unknown> = {};
  let problem: string | undefined;
  if (yaml !== null) {
    try {
      const parsed = YAML.parse(yaml, { logLevel: 'error' });
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) fm = parsed;
      else if (parsed) problem = 'frontmatter is not a set of properties';
    } catch (e: any) {
      problem = String(e.message).split('\n')[0];
    }
  }
  const parts = rel.split('/');
  return {
    path: rel,
    title: text(fm.title) || text(fm.name) || path.posix.basename(rel, '.md'),
    category: parts[0] === 'collections' && parts.length > 2 ? parts[1] : parts.length > 1 ? parts[0] : 'root',
    type: text(fm.type),
    description: text(fm.description),
    status: text(fm.status) || 'stable',
    tags: strings(fm.tags).map(t => t.replace(/^#/, '')),
    aliases: strings(fm.aliases),
    sources: (Array.isArray(fm.sources) ? fm.sources : [])
      .filter((s: any) => typeof s?.resource === 'string')
      .map((s: any) => ({ resource: s.resource, title: text(s.title) })),
    yaml: yaml ?? '',
    body,
    navigation: isNavigation(rel),
    ...(problem ? { problem } : {}),
  };
}

/** Reads every page of the bundle except `assets/` (archived originals and transcripts). */
export function loadWiki(wikiDir: string): Wiki {
  const linkIndex = buildBundleLinkIndex(wikiDir);
  const rels = [...new Set([...linkIndex.values()].flat())].sort((a, b) => a.localeCompare(b));
  const pages = rels.map(rel => parsePage(rel, fs.readFileSync(path.join(wikiDir, rel), 'utf8')));
  return { dir: wikiDir, pages, byPath: new Map(pages.map(p => [p.path, p])), linkIndex };
}

// ---- Text ----

/** Lowercase without diacritics, so `Müller`, `MULLER` and `muller` are the same word. */
export function fold(value: string): string {
  return value.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/ß/g, 'ss');
}

export const tokenize = (value: string): string[] => fold(value).match(/[\p{L}\p{N}]+/gu) ?? [];

const STOPWORDS = new Set(
  ('a an and are as at be by for from how in is it of on or that the this to was what when where which who why with ' +
    'der die das den dem des ein eine einer eines einem einen und oder ist sind im in am an auf aus bei mit nach von vom zu zum zur ' +
    'wie was wer wo wann warum welche welcher welches fur').split(' ')
);

/** `[label](url)` with one level of parentheses in the URL; optional title. */
const MD_LINK = /!?\[((?:[^[\]]|\[[^\]]*\])*)\]\(\s*(?:<([^>\n]+)>|((?:[^()\s]|\([^()\s]*\))+))(?:\s+"[^"]*")?\s*\)/g;
const WIKILINK = /(!?)\[\[([^\]\n]+?)\]\]/g;

/** Markdown as readable prose: links become their labels, HTML tags and comments go. */
export function plainMarkdown(markdown: string): string {
  return markdown
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(MD_LINK, '$1')
    .replace(WIKILINK, (_m, _bang, inner: string) => inner.split(/\\?\|/).pop()!.trim())
    .replace(/<\/?[a-zA-Z][^>\n]*>/g, '')
    .replace(/(\*\*|__|`)/g, '');
}

interface Section {
  heading: string;
  level: number;
  /** Line numbers in the body: the heading's, and the first after the section's own text. */
  start: number;
  end: number;
}

/** The headings of a markdown body, ignoring `#` lines inside code fences. */
export function sections(body: string): Section[] {
  const lines = body.split(/\r?\n/);
  const result: Section[] = [{ heading: '', level: 0, start: 0, end: lines.length }];
  let fence = '';
  lines.forEach((line, i) => {
    const mark = /^\s*(```|~~~)/.exec(line)?.[1];
    if (mark && (!fence || fence === mark)) fence = fence ? '' : mark;
    if (fence || mark) return;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!m) return;
    result[result.length - 1].end = i;
    result.push({ heading: plainMarkdown(m[2]).trim(), level: m[1].length, start: i, end: lines.length });
  });
  return result;
}

/** A heading and everything below it, down to the next heading of the same or a higher level. */
export function sectionText(body: string, heading: string): string | null {
  const wanted = tokenize(heading).join(' ');
  const all = sections(body);
  const at = all.findIndex(s => s.level > 0 && tokenize(s.heading).join(' ') === wanted);
  if (at < 0 || !wanted) return null;
  const next = all.slice(at + 1).find(s => s.level <= all[at].level);
  return body.split(/\r?\n/).slice(all[at].start, next?.start).join('\n').trim() + '\n';
}

// ---- Search ----

const WEIGHTS = { title: 6, alias: 6, tag: 4, heading: 3, description: 3, body: 1 };
const K1 = 1.2;
const B = 0.6;

interface IndexedPage {
  page: WikiPage;
  /** Weighted count of each word over the page's fields. */
  counts: Map<string, number>;
  length: number;
}

function indexPage(page: WikiPage): IndexedPage {
  const counts = new Map<string, number>();
  const add = (value: string, weight: number) => {
    const words = tokenize(value);
    for (const w of words) counts.set(w, (counts.get(w) ?? 0) + weight);
    return words.length;
  };
  add(page.title, WEIGHTS.title);
  page.aliases.forEach(a => add(a, WEIGHTS.alias));
  page.tags.forEach(t => add(t, WEIGHTS.tag));
  add(page.description, WEIGHTS.description);
  sections(page.body).forEach(s => add(s.heading, WEIGHTS.heading));
  return { page, counts, length: add(plainMarkdown(page.body), WEIGHTS.body) };
}

/** Whether two words are at most `max` edits apart (insert, delete, replace, swap neighbours). */
export function withinEdits(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let before: number[] = [];
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1];
      row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (same ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], before[j - 2] + 1);
    }
    if (Math.min(...row) > max) return false;
    before = previous;
    previous = row;
  }
  return previous[b.length] <= max;
}

/** The wiki's words a query word stands for: itself, longer words it starts, else likely typos. */
function expand(term: string, vocabulary: Iterable<string>): Map<string, number> {
  const found = new Map<string, number>();
  const typos = new Map<string, number>();
  const max = /\d/.test(term) || term.length < 5 ? 0 : term.length < 8 ? 1 : 2;
  for (const word of vocabulary) {
    if (word === term) found.set(word, 1);
    else if (term.length >= 3 && word.startsWith(term)) found.set(word, 0.6);
    else if (max && withinEdits(term, word, max)) typos.set(word, 0.4);
  }
  return found.size ? found : typos;
}

const same = (a: string, b: string) => fold(a) === fold(b);

export function matchesFilter(page: WikiPage, filter: PageFilter): boolean {
  return (
    !page.navigation &&
    (!filter.category || same(page.category, filter.category)) &&
    (!filter.type || same(page.type, filter.type)) &&
    (!filter.tag || page.tags.some(t => same(t, filter.tag!.replace(/^#/, '')))) &&
    (!filter.status || same(page.status, filter.status))
  );
}

/** The passage with the most of the matched words, shortened around the first of them. */
function bestSnippet(page: WikiPage, words: Set<string>, maxChars = 320): { heading: string; snippet: string } {
  const lines = page.body.split(/\r?\n/);
  let best = { score: 0, heading: '', text: '' };
  for (const section of sections(page.body)) {
    const own = lines.slice(section.level ? section.start + 1 : 0, section.end).join('\n');
    for (const block of plainMarkdown(own).split(/\n\s*\n/)) {
      const tokens = tokenize(block);
      const distinct = new Set(tokens.filter(t => words.has(t)));
      const score = distinct.size + Math.min(tokens.filter(t => words.has(t)).length, 9) / 10;
      if (distinct.size && score > best.score) best = { score, heading: section.heading, text: block };
    }
  }
  const passage = (best.text || page.description || plainMarkdown(page.body).replace(/^#.*$/gm, '')).replace(/\s+/g, ' ').trim();
  if (passage.length <= maxChars) return { heading: best.heading, snippet: passage };
  let first = 0;
  for (const m of passage.matchAll(/[\p{L}\p{N}\p{M}]+/gu)) {
    if (tokenize(m[0]).some(t => words.has(t))) {
      first = m.index;
      break;
    }
  }
  let start = Math.max(0, Math.min(first - 80, passage.length - maxChars));
  if (start > 0) start = passage.indexOf(' ', start) + 1;
  let end = Math.min(passage.length, start + maxChars);
  if (end < passage.length) end = Math.max(passage.lastIndexOf(' ', end), start + 1);
  return { heading: best.heading, snippet: `${start > 0 ? '… ' : ''}${passage.slice(start, end)}${end < passage.length ? ' …' : ''}` };
}

/**
 * Ranks pages by BM25 over weighted fields. Words in "double quotes" must appear together.
 * Pages matching more of the query's words come first among otherwise similar ones.
 */
export function searchWiki(wiki: Wiki, query: string, filter: PageFilter = {}): SearchHit[] {
  const phrases = [...query.matchAll(/"([^"]+)"/g)].map(m => tokenize(m[1])).filter(p => p.length);
  const all = [...new Set(tokenize(query))];
  const meaningful = all.filter(t => !STOPWORDS.has(t));
  const terms = meaningful.length ? meaningful : all;
  if (!terms.length) return [];

  const docs = wiki.pages.filter(p => !p.navigation).map(indexPage);
  const averageLength = docs.reduce((sum, d) => sum + d.length, 0) / (docs.length || 1) || 1;
  const vocabulary = new Set(docs.flatMap(d => [...d.counts.keys()]));
  const expansions = terms.map(term => {
    const words = expand(term, vocabulary);
    const having = docs.filter(d => [...words.keys()].some(w => d.counts.has(w))).length;
    return { term, words, idf: Math.log(1 + (docs.length - having + 0.5) / (having + 0.5)) };
  });

  const hits: { page: WikiPage; score: number; matched: string[]; words: Set<string> }[] = [];
  for (const { page, counts, length } of docs) {
    if (!matchesFilter(page, filter)) continue;
    if (phrases.length) {
      const fields = [page.title, page.description, ...page.aliases, ...page.tags, plainMarkdown(page.body)].map(f => ` ${tokenize(f).join(' ')} `);
      if (!phrases.every(p => fields.some(f => f.includes(` ${p.join(' ')} `)))) continue;
    }
    let score = 0;
    const matched: string[] = [];
    const words = new Set<string>();
    for (const { term, words: expanded, idf } of expansions) {
      let frequency = 0;
      for (const [word, weight] of expanded) {
        const count = counts.get(word);
        if (!count) continue;
        frequency += count * weight;
        words.add(word);
      }
      if (!frequency) continue;
      matched.push(term);
      score += (idf * frequency * (K1 + 1)) / (frequency + K1 * (1 - B + (B * length) / averageLength));
    }
    if (matched.length) hits.push({ page, score: score * (matched.length / terms.length), matched, words });
  }
  return hits
    .sort((a, b) => b.score - a.score || a.page.path.localeCompare(b.page.path))
    .map(({ words, ...hit }) => {
      // Lazily computed: only the hits that are shown need a snippet
      let passage: { heading: string; snippet: string } | undefined;
      const get = () => (passage ??= bestSnippet(hit.page, words));
      return { ...hit, get heading() { return get().heading; }, get snippet() { return get().snippet; } };
    });
}

// ---- Pages and links ----

/** The pages a path, title, alias or file name means; more than one when it is ambiguous. */
export function findPages(wiki: Wiki, reference: string): WikiPage[] {
  let clean = reference.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (clean.startsWith('wiki/')) clean = clean.slice(5);
  const key = clean.toLowerCase().replace(/\.md$/, '');
  if (!key) return [];
  const exact = wiki.pages.filter(p => p.path.slice(0, -3).toLowerCase() === key);
  if (exact.length) return exact;
  const byName = wiki.pages.filter(p => !p.navigation && [p.title, path.posix.basename(p.path, '.md')].some(n => same(n, clean.replace(/\.md$/i, ''))));
  if (byName.length) return byName;
  const byAlias = wiki.pages.filter(p => p.aliases.some(a => same(a, clean)));
  return byAlias.length ? byAlias : (wiki.linkIndex.get(key) ?? []).map(rel => wiki.byPath.get(rel)!);
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** A page's links to other pages, and the link targets that have no page. */
export function outgoing(wiki: Wiki, page: WikiPage): { links: PageLink[]; missing: string[] } {
  const links = new Map<string, PageLink>();
  const missing = new Set<string>();
  const add = (rel: string, kind: PageLink['kind']) => {
    const target = wiki.byPath.get(rel);
    if (target && target !== page && !links.has(rel)) links.set(rel, { path: rel, title: target.title, kind });
    return Boolean(target);
  };
  const prose = page.body
    .replace(/^\s*(```|~~~)[\s\S]*?^\s*\1[^\n]*$/gm, '')
    .replace(/`[^`\n]*`/g, '');

  for (const m of prose.matchAll(MD_LINK)) {
    const href = safeDecode((m[2] ?? m[3]).split('#')[0]);
    if (m[0].startsWith('!') || !/\.md$/i.test(href) || /^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
    const rel = href.startsWith('/') ? path.posix.normalize(href).slice(1) : path.posix.join(path.posix.dirname(page.path), href);
    // Links into assets/ lead to archived notes, which are files but not pages
    if (!add(rel, 'link') && !rel.startsWith('assets/')) missing.add(rel);
  }
  for (const m of `${prose}\n${page.yaml}`.matchAll(WIKILINK)) {
    const target = m[2].split(/\\?\|/)[0].split('#')[0].trim();
    if (m[1] || !target) continue;
    const candidates = wiki.linkIndex.get(target.toLowerCase().replace(/\.md$/, '')) ?? [];
    const rel = resolveWikilinkTarget(target, page.path, wiki.linkIndex);
    if (rel) add(rel, 'link');
    else if (!candidates.length) missing.add(target);
  }
  for (const s of page.sources) add(s.resource.replace(/^\//, ''), 'source');
  return { links: [...links.values()], missing: [...missing] };
}

/** The pages that link to this one; generated navigation is left out. */
export function backlinks(wiki: Wiki, page: WikiPage): PageLink[] {
  return wiki.pages
    .filter(p => p !== page && !p.navigation)
    .flatMap(p => outgoing(wiki, p).links.filter(l => l.path === page.path).map(l => ({ path: p.path, title: p.title, kind: l.kind })));
}

const overlap = <T>(a: Set<T>, b: Set<T>): T[] => [...a].filter(x => b.has(x));
const ratio = <T>(a: Set<T>, b: Set<T>) => (a.size && b.size ? overlap(a, b).length / Math.sqrt(a.size * b.size) : 0);

/** Pages related to one: direct links, common links, tags and sources, and similar distinctive words. */
export function similarPages(wiki: Wiki, page: WikiPage, filter: PageFilter = {}): { page: WikiPage; score: number; reasons: string[] }[] {
  const docs = wiki.pages.filter(p => !p.navigation || p === page).map(indexPage);
  const frequency = new Map<string, number>();
  for (const d of docs) for (const w of d.counts.keys()) frequency.set(w, (frequency.get(w) ?? 0) + 1);
  const features = docs.map(({ page: p, counts }) => {
    const vector = new Map<string, number>();
    let squares = 0;
    for (const [w, n] of counts) {
      if (STOPWORDS.has(w)) continue;
      const weight = (1 + Math.log(n)) * Math.log(docs.length / frequency.get(w)!);
      if (weight <= 0) continue;
      vector.set(w, weight);
      squares += weight * weight;
    }
    return {
      page: p,
      vector,
      norm: Math.sqrt(squares) || 1,
      links: new Set(outgoing(wiki, p).links.map(l => l.path)),
      tags: new Set(p.tags.map(fold)),
      sources: new Set(p.sources.map(s => s.resource)),
    };
  });
  const self = features.find(f => f.page === page)!;
  return features
    .filter(f => f !== self && matchesFilter(f.page, filter))
    .map(f => {
      let dot = 0;
      for (const [w, v] of self.vector) dot += v * (f.vector.get(w) ?? 0);
      const words = dot / (self.norm * f.norm);
      const linked = self.links.has(f.page.path) || f.links.has(page.path);
      const tags = overlap(self.tags, f.tags);
      const common = overlap(self.links, f.links);
      const sources = overlap(self.sources, f.sources);
      const score = 0.4 * words + (linked ? 0.2 : 0) + 0.15 * ratio(self.tags, f.tags) + 0.15 * ratio(self.links, f.links) + 0.1 * ratio(self.sources, f.sources);
      const reasons = [
        ...(linked ? ['linked'] : []),
        ...(tags.length ? [`tags: ${tags.slice(0, 5).join(', ')}`] : []),
        ...(common.length ? [`${common.length} common link${common.length > 1 ? 's' : ''}`] : []),
        ...(sources.length ? [`${sources.length} common source${sources.length > 1 ? 's' : ''}`] : []),
        ...(words >= 0.1 ? ['similar words'] : []),
      ];
      return { page: f.page, score, reasons };
    })
    .filter(r => r.reasons.length)
    .sort((a, b) => b.score - a.score || a.page.path.localeCompare(b.page.path));
}
