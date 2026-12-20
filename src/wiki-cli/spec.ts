import { createRequire } from 'module';
import type { CliDef, FlagDef, JsonSchema } from 'openapi-cli-kit';

const { version } = createRequire(import.meta.url)('../../package.json') as { version: string };

const vault: FlagDef = {
  name: '--vault',
  description: 'The vault (the folder that holds wiki/). Default: $MM_VAULT, else the current folder or the nearest one above it with a wiki/',
  schema: { type: 'string' },
};
const limit = (fallback: number): FlagDef => ({
  name: '--limit',
  short: '-n',
  description: 'The most entries to return',
  schema: { type: 'integer', minimum: 1, maximum: 1000, default: fallback },
});
const filters: FlagDef[] = [
  { name: '--category', short: '-c', description: 'Only this category: a collection such as concepts or persons, or summaries, overviews' },
  { name: '--type', description: 'Only pages of this frontmatter type, e.g. Concept' },
  { name: '--tag', description: 'Only pages with this tag' },
  { name: '--status', description: 'Only pages with this status', schema: { type: 'string', enum: ['draft', 'stable', 'deprecated'] } },
];
const page = {
  name: 'page',
  description: 'A page by path (collections/persons/Ada Lovelace.md), title, alias or file name. Quote names with spaces',
};

const string: JsonSchema = { type: 'string' };
const integer: JsonSchema = { type: 'integer' };
const list = (items: JsonSchema): JsonSchema => ({ type: 'array', items });
const ref = (name: string): JsonSchema => ({ $ref: `#/components/schemas/${name}` });
const object = (properties: Record<string, JsonSchema>, optional: string[] = []): JsonSchema => ({
  type: 'object',
  required: Object.keys(properties).filter(k => !optional.includes(k)),
  properties,
});
const summary = {
  path: { type: 'string', description: 'Relative to wiki/' },
  title: string,
  category: string,
  type: string,
  description: string,
  status: string,
  tags: list(string),
};

/** `mm-wiki`: read-only search over the compiled wiki. Source of its OpenAPI contract and of the skill's command reference. */
export const wikiCli: CliDef = {
  binary: 'mm-wiki',
  version,
  summary: "Search and read a Mycelium Mind vault's compiled wiki, straight from its Markdown files.",
  description: `Reads wiki/ on every call: no server, index, embeddings or model, and nothing is ever written. Search matches words
(with prefixes and small typos), not meaning. For semantic search, run the MCP server instead: mm rag.`,
  examples: [
    'mm-wiki search "credit outlook" --category concepts --limit 5 --json',
    'mm-wiki get "Ada Lovelace" --section Biography',
    'mm-wiki links "Ada Lovelace" --json',
    'mm-wiki list --tag economics --vault ./my-wiki',
  ],
  responses: {
    NotFound: 'Not found: no such page, or no such section in it',
    Conflict: 'Ambiguous: several pages have this name (the hint lists their paths)',
  },
  schemas: {
    Page: object(summary),
    Hit: object({
      ...summary,
      score: { type: 'number', description: 'Comparable within one search only' },
      matched: { ...list(string), description: 'The query words found in the page' },
      heading: { type: 'string', description: 'The section the snippet is from' },
      snippet: string,
    }),
    SearchResult: object({ query: string, total: { type: 'integer', description: 'All matching pages, before --limit' }, results: list(ref('Hit')) }),
    PageList: object({ total: integer, pages: list(ref('Page')) }),
    Document: object(
      {
        ...summary,
        aliases: list(string),
        sources: list(object({ resource: string, title: string })),
        headings: list(string),
        content: { type: 'string', description: 'The Markdown without frontmatter, or only the section asked for' },
      },
    ),
    Count: object({ name: string, pages: integer }),
    Categories: object({ categories: list(ref('Count')), types: list(ref('Count')), tags: list(ref('Count')) }),
    Similar: object({
      page: string,
      results: list(object({ ...summary, score: { type: 'number' }, reasons: list(string) })),
    }),
    Link: object({ path: string, title: string, kind: { type: 'string', enum: ['link', 'source'], description: 'source: listed under sources in the frontmatter' } }),
    Links: object({
      page: string,
      outgoing: list(ref('Link')),
      incoming: list(ref('Link')),
      missing: { ...list(string), description: 'Link targets without a page' },
    }),
    Stats: object({
      wiki: { type: 'string', description: 'The folder read' },
      pages: integer,
      words: integer,
      categories: list(ref('Count')),
      statuses: list(ref('Count')),
      missingPages: { type: 'integer', description: 'Link targets without a page' },
      mostWanted: { ...list(object({ target: string, pages: integer })), description: 'Those most pages link to' },
      unreadable: { ...list(object({ path: string, problem: string })), description: 'Pages with invalid frontmatter' },
    }),
  },
  ops: [
    {
      id: 'search',
      cmd: 'search',
      method: 'get',
      summary: 'Find pages by words, best first, each with its best passage',
      description: `Titles, aliases and tags count most, then headings and descriptions, then the text. Put words in double quotes
inside the query to find them together: '"interest rate" policy'. Finding nothing is a success with total 0.`,
      args: [{ name: 'query', description: 'The words to look for' }],
      flags: [...filters, limit(10), vault],
      missing: false,
      result: { description: 'The best pages with snippets', schema: 'SearchResult' },
    },
    {
      id: 'get',
      cmd: 'get',
      method: 'get',
      summary: 'Print a page, or one section of it',
      args: [page],
      flags: [{ name: '--section', short: '-s', description: 'Only this heading and what is below it' }, vault],
      conflicts: true,
      result: { description: "The page's Markdown; with --json also its properties and headings", schema: 'Document' },
    },
    {
      id: 'list',
      cmd: 'list',
      method: 'get',
      summary: 'List pages by category, type, tag or status',
      flags: [...filters, limit(100), vault],
      result: { description: 'The pages by path', schema: 'PageList' },
    },
    {
      id: 'categories',
      cmd: 'categories',
      method: 'get',
      summary: 'The categories, types and tags in use, with page counts',
      flags: [vault],
      result: { description: 'The values the filters take', schema: 'Categories' },
    },
    {
      id: 'similar',
      cmd: 'similar',
      method: 'get',
      summary: 'Pages related to a page, best first, with the reasons',
      description: 'Compares links, tags, sources and distinctive words.',
      args: [page],
      flags: [...filters, limit(10), vault],
      conflicts: true,
      result: { description: 'The related pages', schema: 'Similar' },
    },
    {
      id: 'links',
      cmd: 'links',
      method: 'get',
      summary: 'What a page links to, and which pages link to it',
      args: [page],
      flags: [vault],
      conflicts: true,
      result: { description: 'Outgoing and incoming links', schema: 'Links' },
    },
    {
      id: 'stats',
      cmd: 'stats',
      method: 'get',
      summary: 'Page counts, links to missing pages, and pages with invalid frontmatter',
      flags: [{ ...limit(20), description: 'The most missing pages to list' }, vault],
      result: { description: 'The state of the wiki', schema: 'Stats' },
    },
  ],
};
