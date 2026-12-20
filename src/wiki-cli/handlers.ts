import * as fs from 'fs';
import * as path from 'path';
import { CliError, type Handlers, type Io } from 'openapi-cli-kit';
import {
  backlinks,
  findPages,
  loadWiki,
  matchesFilter,
  outgoing,
  searchWiki,
  sections,
  sectionText,
  similarPages,
  tokenize,
  type PageLink,
  type Wiki,
  type WikiPage,
} from '../core/wiki-search.js';

const isDir = (dir: string) => fs.existsSync(dir) && fs.statSync(dir).isDirectory();

/** The wiki folder of `--vault`, `MM_VAULT`, or the nearest vault from the current folder upwards. */
export function findWikiDir(vault: string | undefined, io: Pick<Io, 'cwd' | 'env'>): string {
  const given = vault || io.env.MM_VAULT;
  if (given) {
    const root = path.resolve(io.cwd, given);
    if (isDir(path.join(root, 'wiki'))) return path.join(root, 'wiki');
    throw new CliError(400, `No wiki/ folder in ${root}`, `Point ${vault ? '--vault' : 'MM_VAULT'} at the vault, the folder that holds wiki/`);
  }
  for (let dir = path.resolve(io.cwd); ; dir = path.dirname(dir)) {
    if (isDir(path.join(dir, 'wiki'))) return path.join(dir, 'wiki');
    if (dir === path.dirname(dir)) throw new CliError(400, `No vault at or above ${io.cwd}`, 'Give the vault with --vault <folder>, or set MM_VAULT');
  }
}

const open = (flags: Record<string, any>, io: Io) => loadWiki(findWikiDir(flags.vault, io));

function onePage(wiki: Wiki, reference: string): WikiPage {
  const found = findPages(wiki, reference);
  if (found.length === 1) return found[0];
  if (found.length) {
    throw new CliError(409, `"${reference}" names ${found.length} pages`, `Use a path: ${found.map(p => `"${p.path}"`).join(', ')}`);
  }
  const near = searchWiki(wiki, reference).slice(0, 3).map(h => `"${h.page.path}"`);
  throw new CliError(404, `No page "${reference}"`, near.length ? `Did you mean ${near.join(', ')}?` : 'Find pages with: mm-wiki search <words>');
}

const summary = ({ path, title, category, type, description, status, tags }: WikiPage) => ({ path, title, category, type, description, status, tags });
const round = (n: number) => Math.round(n * 1000) / 1000;
const note = (p: WikiPage) => (p.status === 'stable' ? '' : ` [${p.status}]`);

function counts(values: string[]): { name: string; pages: number }[] {
  const all = new Map<string, number>();
  for (const v of values) if (v) all.set(v, (all.get(v) ?? 0) + 1);
  return [...all].map(([name, pages]) => ({ name, pages })).sort((a, b) => b.pages - a.pages || a.name.localeCompare(b.name));
}

const countText = (title: string, rows: { name: string; pages: number }[]) =>
  `${title}: ${rows.length ? rows.map(r => `${r.name} (${r.pages})`).join(', ') : '(none)'}\n`;
const linkText = (title: string, links: PageLink[]) =>
  `${title} (${links.length})\n${links.map(l => `  ${l.path}${l.kind === 'source' ? ' (source)' : ''}\n`).join('')}`;

export const handlers = (): Handlers => ({
  async search({ args, flags, io }) {
    if (!tokenize(args.query).length) throw new CliError(400, 'The query has no words', 'Give at least one word or number');
    const hits = searchWiki(open(flags, io), args.query, flags);
    const shown = hits.slice(0, flags.limit);
    const results = shown.map(h => ({ ...summary(h.page), score: round(h.score), matched: h.matched, heading: h.heading, snippet: h.snippet }));
    return {
      body: { query: args.query, total: hits.length, results },
      text: hits.length
        ? shown.map((h, i) => `${i + 1}. ${h.page.title}${note(h.page)}\n   ${h.page.path}${h.heading ? ` > ${h.heading}` : ''}\n   ${h.snippet}\n`).join('\n') +
          (hits.length > shown.length ? `\n${shown.length} of ${hits.length} pages (--limit)\n` : '')
        : 'No pages found. Try fewer or other words, or mm-wiki categories.\n',
    };
  },

  async get({ args, flags, io }) {
    const page = onePage(open(flags, io), args.page);
    const headings = sections(page.body).filter(s => s.level).map(s => s.heading);
    let content = page.body.trim() + '\n';
    if (flags.section !== undefined) {
      const section = sectionText(page.body, flags.section);
      if (section === null) {
        throw new CliError(404, `No section "${flags.section}" in ${page.path}`, headings.length ? `Its sections: ${headings.join(' | ')}` : 'The page has no headings');
      }
      content = section;
    }
    return { body: { ...summary(page), aliases: page.aliases, sources: page.sources, headings, content }, text: content };
  },

  async list({ flags, io }) {
    const pages = open(flags, io).pages.filter(p => matchesFilter(p, flags));
    const shown = pages.slice(0, flags.limit);
    return {
      body: { total: pages.length, pages: shown.map(summary) },
      text: pages.length
        ? shown.map(p => `${p.path}${note(p)}${p.description ? ` - ${p.description}` : ''}\n`).join('') +
          (pages.length > shown.length ? `${shown.length} of ${pages.length} pages (--limit)\n` : '')
        : 'No pages found.\n',
    };
  },

  async categories({ flags, io }) {
    const pages = open(flags, io).pages.filter(p => !p.navigation);
    const body = { categories: counts(pages.map(p => p.category)), types: counts(pages.map(p => p.type)), tags: counts(pages.flatMap(p => [...new Set(p.tags)])) };
    return { body, text: countText('Categories', body.categories) + countText('Types', body.types) + countText('Tags', body.tags) };
  },

  async similar({ args, flags, io }) {
    const wiki = open(flags, io);
    const page = onePage(wiki, args.page);
    const related = similarPages(wiki, page, flags).slice(0, flags.limit);
    return {
      body: { page: page.path, results: related.map(r => ({ ...summary(r.page), score: round(r.score), reasons: r.reasons })) },
      text: related.length ? related.map(r => `${r.page.path}${note(r.page)} (${r.reasons.join('; ')})\n`).join('') : 'No related pages found.\n',
    };
  },

  async links({ args, flags, io }) {
    const wiki = open(flags, io);
    const page = onePage(wiki, args.page);
    const { links, missing } = outgoing(wiki, page);
    const incoming = backlinks(wiki, page);
    return {
      body: { page: page.path, outgoing: links, incoming, missing },
      text: linkText('Links to', links) + linkText('Linked from', incoming) + (missing.length ? `No page yet (${missing.length})\n${missing.map(m => `  ${m}\n`).join('')}` : ''),
    };
  },

  async stats({ flags, io }) {
    const wiki = open(flags, io);
    const pages = wiki.pages.filter(p => !p.navigation);
    const wanted = counts(pages.flatMap(p => outgoing(wiki, p).missing)).map(({ name, pages }) => ({ target: name, pages }));
    const body = {
      wiki: wiki.dir,
      pages: pages.length,
      words: pages.reduce((sum, p) => sum + tokenize(p.body).length, 0),
      categories: counts(pages.map(p => p.category)),
      statuses: counts(pages.map(p => p.status)),
      missingPages: wanted.length,
      mostWanted: wanted.slice(0, flags.limit),
      unreadable: wiki.pages.filter(p => p.problem).map(p => ({ path: p.path, problem: p.problem! })),
    };
    return {
      body,
      text:
        `${body.wiki}\n${body.pages} pages, ${body.words} words\n` +
        countText('Categories', body.categories) +
        countText('Statuses', body.statuses) +
        `Links to missing pages: ${body.missingPages}\n${body.mostWanted.map(m => `  ${m.target} (${m.pages})\n`).join('')}` +
        (body.unreadable.length ? `Invalid frontmatter: ${body.unreadable.length}\n${body.unreadable.map(u => `  ${u.path}: ${u.problem}\n`).join('')}` : ''),
    };
  },
});
