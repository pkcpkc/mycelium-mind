/**
 * Open Knowledge Format (OKF) v0.3 helpers.
 *
 * The compiled `wiki/` folder of a vault is an OKF bundle: the bundle-root `index.md`
 * declares `okf_version`, every page with a `type` is a concept, and relationships
 * between concepts are standard Markdown links (OKF does not treat `[[wikilinks]]`
 * as links).
 */
import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import { config } from '../utils/config.js';
import { gitCommit, trackEngineWrite } from '../utils/git.js';
import { SourceReference } from './types.js';

export const OKF_VERSION = '0.3';

export const OKF_STATUSES = ['draft', 'stable', 'deprecated'] as const;

/** Producer name used in `generated.by` actor identifiers. */
export const PRODUCER = 'mycelium-mind';

/** RFC 3339 date-time in UTC without milliseconds, e.g. 2026-12-04T10:00:00Z. */
export function okfTimestamp(date: Date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Actor for LLM-synthesized content, in the OKF `<producer>/<version>` form. */
export function agentActor(): string {
  return `${PRODUCER}/${config.baseModelName || 'unknown-model'}`;
}

/** Actor for deterministic, engine-generated content (overviews, clouds, indexes). */
export function processActor(name?: string): string {
  return name ? `process:${PRODUCER}/${name}` : `process:${PRODUCER}`;
}

/** Converts a vault-relative or wiki-relative path into an OKF bundle-root path (`/summaries/x.md`). */
export function toBundlePath(p: string): string {
  let clean = p.replace(/\\/g, '/');
  if (clean.startsWith('./')) clean = clean.slice(2);
  if (clean.startsWith('wiki/')) clean = clean.slice(5);
  return clean.startsWith('/') ? clean : `/${clean}`;
}

/** Percent-encodes each segment of a relative path so it is a valid RFC 3986 URI reference. */
export function encodeLinkPath(relPath: string): string {
  return relPath
    .replace(/\\/g, '/')
    .split('/')
    .map(seg => (seg === '.' || seg === '..' ? seg : encodeURIComponent(seg)))
    .join('/');
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/** Splits a markdown document into its frontmatter block (including delimiters) and body. */
export function splitFrontmatter(content: string): { frontmatterBlock: string; yaml: string | null; body: string } {
  const match = content.match(FRONTMATTER_RE);
  if (!match) return { frontmatterBlock: '', yaml: null, body: content };
  return { frontmatterBlock: match[0], yaml: match[1], body: content.slice(match[0].length) };
}

/**
 * Returns the document without the given frontmatter fields. Used for prompts, so the model does not
 * have to copy engine-owned fields such as a long `sources` list. Unparseable frontmatter is left as is.
 */
export function withoutFrontmatterFields(content: string, fields: string[]): string {
  const { yaml, body } = splitFrontmatter(content);
  if (yaml === null) return content;
  let fm: any;
  try {
    fm = YAML.parse(yaml);
  } catch {
    return content;
  }
  if (!fm || typeof fm !== 'object' || Array.isArray(fm) || !fields.some((f) => f in fm)) return content;
  for (const field of fields) delete fm[field];
  return `---\n${YAML.stringify(fm)}---\n${body}`;
}

/** Reads the `sources` of a page, also when its frontmatter is not valid YAML. */
export function readSources(content: string): SourceReference[] {
  const { yaml } = splitFrontmatter(content);
  if (yaml === null) return [];
  try {
    const sources = YAML.parse(yaml)?.sources;
    return Array.isArray(sources) ? sources.filter((s) => typeof s?.resource === 'string') : [];
  } catch {
    return [...yaml.matchAll(/^\s*-?\s*resource:\s*["']?(\/.+?)["']?\s*$/gm)].map((m) => ({
      resource: m[1],
      title: path.basename(m[1], m[1].startsWith('/summaries/') ? '.md' : ''),
    }));
  }
}

function mergeSources(existing: unknown, added: SourceReference[]): any[] {
  const result: any[] = [];
  const seen = new Set<string>();
  const list = Array.isArray(existing) ? existing : [];
  for (const entry of [...list, ...added]) {
    if (!entry || typeof entry !== 'object' || typeof (entry as any).resource !== 'string') continue;
    const key = (entry as any).resource;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(entry);
  }
  return result;
}

/**
 * Normalizes the frontmatter of an LLM-compiled entity card to OKF v0.3:
 * - `type` is non-empty (falls back to the collection's singular name),
 * - `title` defaults to the entity name,
 * - `generated` is stamped by the engine with a proper actor and timestamp,
 * - `status` is one of draft | stable | deprecated (anything else is dropped, meaning stable),
 * - `sources` lists the summaries the card was compiled from, merged with prior sources.
 * Unknown keys are preserved. If the frontmatter cannot be parsed, the text is returned unchanged.
 */
export function finalizeEntityCard(
  text: string,
  options: { entityName: string; schemaName: string; sources: SourceReference[]; at?: string }
): string {
  const { yaml, body } = splitFrontmatter(text);
  let fm: Record<string, any> = {};
  if (yaml !== null) {
    try {
      const parsed = YAML.parse(yaml);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return text;
      fm = parsed;
    } catch {
      return text;
    }
  }

  const singular = options.schemaName.replace(/s$/, '');
  if (typeof fm.type !== 'string' || !fm.type.trim()) {
    fm.type = singular.charAt(0).toUpperCase() + singular.slice(1);
  }
  if (!fm.title) fm.title = options.entityName;
  fm.generated = { by: agentActor(), at: options.at || okfTimestamp() };
  if (fm.status !== undefined && !(OKF_STATUSES as readonly string[]).includes(fm.status)) {
    delete fm.status;
  }
  if (fm.status !== 'deprecated') delete fm.superseded_by;
  fm.sources = mergeSources(fm.sources, options.sources);
  if (fm.sources.length === 0) delete fm.sources;

  const bodyText = yaml === null ? text : body;
  return `---\n${YAML.stringify(fm)}---\n${bodyText.replace(/^\r?\n/, '')}`;
}

/**
 * Index of the bundle's markdown pages, keyed by lowercase basename and by lowercase
 * bundle-relative path without extension. Values are bundle-relative paths.
 */
export function buildBundleLinkIndex(wikiDir: string): Map<string, string[]> {
  const index = new Map<string, string[]>();
  const add = (key: string, rel: string) => {
    const list = index.get(key) || [];
    if (!list.includes(rel)) list.push(rel);
    index.set(key, list);
  };

  function walk(dir: string) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(wikiDir, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        if (rel === 'assets') continue;
        walk(full);
      } else if (entry.name.endsWith('.md')) {
        const noExt = rel.slice(0, -3);
        add(noExt.toLowerCase(), rel);
        if (entry.name === 'index.md') {
          const parent = path.posix.dirname(rel);
          if (parent !== '.') add(parent.toLowerCase(), rel);
        } else {
          add(path.basename(entry.name, '.md').toLowerCase(), rel);
        }
      }
    }
  }

  walk(wikiDir);
  return index;
}

export function resolveWikilinkTarget(target: string, fileRel: string, index: Map<string, string[]>): string | null {
  const all = index.get(target.trim().toLowerCase().replace(/\.md$/, ''));
  if (!all || all.length === 0) return null;
  // A page mentioning its own name (a summary about a person) means the other page, not itself
  const candidates = all.length > 1 ? all.filter(c => c !== fileRel) : all;
  if (candidates.length === 1) return candidates[0];
  // Ambiguous bare name: prefer a page in the same folder, then an entity card under
  // collections/ (a summary often shares its name with the person or concept it is about).
  // Qualify the target (e.g. [[summaries/Andrej Karpathy]]) to link elsewhere.
  const dir = path.posix.dirname(fileRel);
  const sameDir = candidates.filter(c => path.posix.dirname(c) === dir);
  if (sameDir.length === 1) return sameDir[0];
  const entityCards = candidates.filter(c => c.startsWith('collections/'));
  return entityCards.length === 1 ? entityCards[0] : null;
}

const WIKILINK_RE = /(!?)\[\[([^\]\n]+?)\]\]/g;

/**
 * Converts resolvable `[[Target]]`, `[[Target|Label]]` and `[[Target#Heading]]` wikilinks in a
 * markdown body into OKF Markdown links relative to the containing file. Wikilinks whose target
 * is not (yet) a bundle page, embeds (`![[...]]`) and anything inside code are left untouched,
 * so a later run can resolve them once the target exists.
 */
export function convertWikilinks(body: string, fileRel: string, index: Map<string, string[]>): string {
  const fromDir = path.posix.dirname(fileRel);
  const lines = body.split('\n');
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line.includes('[[')) continue;

    // Leave inline code spans untouched
    const parts = line.split(/(`[^`]*`)/);
    lines[i] = parts
      .map(part => {
        if (part.startsWith('`')) return part;
        return part.replace(WIKILINK_RE, (match, bang, inner) => {
          if (bang) return match;
          const [targetPart, ...labelParts] = inner.split(/\\?\|/);
          const label = labelParts.join('|').trim();
          const hashIdx = targetPart.indexOf('#');
          const target = hashIdx === -1 ? targetPart : targetPart.slice(0, hashIdx);
          const anchor = hashIdx === -1 ? '' : targetPart.slice(hashIdx + 1).trim();
          if (!target.trim()) return match;

          const resolved = resolveWikilinkTarget(target, fileRel, index);
          if (!resolved) return match;

          const rel = path.posix.relative(fromDir === '.' ? '' : fromDir, resolved) || path.posix.basename(resolved);
          const href = encodeLinkPath(rel) + (anchor ? `#${encodeURIComponent(anchor)}` : '');
          const text = label || (anchor ? `${target.trim()} > ${anchor}` : target.trim());
          return `[${text}](${href})`;
        });
      })
      .join('');
  }

  return lines.join('\n');
}

/**
 * Rewrites resolvable wikilinks to Markdown links in every page of the bundle (frontmatter is
 * never touched). Returns the bundle-relative paths of the pages that changed.
 */
export function normalizeBundleLinks(wikiDir: string): string[] {
  const index = buildBundleLinkIndex(wikiDir);
  const changed: string[] = [];

  for (const rels of new Set([...index.values()].flat())) {
    const fullPath = path.join(wikiDir, rels);
    const original = fs.readFileSync(fullPath, 'utf8');
    if (!original.includes('[[')) continue;
    const { frontmatterBlock, body } = splitFrontmatter(original);
    const converted = frontmatterBlock + convertWikilinks(body, rels, index);
    if (converted !== original) {
      fs.writeFileSync(fullPath, converted, 'utf8');
      trackEngineWrite(fullPath);
      gitCommit(fullPath, `Converted wikilinks to OKF links: ${rels}`);
      changed.push(rels);
    }
  }

  return changed;
}
