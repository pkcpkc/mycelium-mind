/**
 * Keeps the `sources` and `assets` of pages complete. They link every statement to its origin, so they are
 * only written by the engine and never taken from a model.
 */
import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import { toSafeFilename } from '../utils/fs-utils.js';
import { BundleFiles, findTarget } from './links.js';
import { readSources, splitFrontmatter, toBundlePath } from './okf.js';
import { SourceReference } from './types.js';
import { parseYamlMapping } from './yaml-repair.js';

/** Archived files a summary was made from, also if its frontmatter is not valid YAML. */
export function summaryAssets(content: string): string[] {
  let assets: unknown;
  try {
    assets = parseYamlMapping(splitFrontmatter(content).yaml ?? '').assets;
  } catch {
    // fall back to the sources
  }
  if (Array.isArray(assets) && assets.length > 0) return assets.map(String);
  return readSources(content).map((s) => `wiki${s.resource}`);
}

/** Names of the original files among the assets of a summary. */
const originalNames = (assets: string[]) =>
  assets.filter((a) => a.includes('/processed/')).map((a) => path.posix.basename(a).normalize('NFC'));

/**
 * Where to save a summary. A summary of the same file is replaced, but one of another file with the same
 * title is kept: the new one gets a number. Write the file before the next `await`, or the name may be taken.
 */
export function summaryPagePath(summariesDir: string, title: string, assets: string[]): string {
  const base = toSafeFilename(title).slice(0, -3);
  const names = new Set(originalNames(assets));
  for (let n = 1; ; n++) {
    const file = path.join(summariesDir, n === 1 ? `${base}.md` : `${base} (${n}).md`);
    if (!fs.existsSync(file)) return file;
    if (originalNames(summaryAssets(fs.readFileSync(file, 'utf8'))).some((name) => names.has(name))) return file;
  }
}

interface Origin {
  sources: SourceReference[];
  assets: unknown;
}

/** `sources` and `assets` of a page, or null without valid frontmatter. */
export function readOrigin(content: string): Origin | null {
  const { yaml } = splitFrontmatter(content);
  if (yaml === null) return null;
  try {
    return { sources: readSources(content), assets: parseYamlMapping(yaml).assets };
  } catch {
    return null;
  }
}

/** Sets `sources` and `assets` of a page the model wrote again. The rest of the frontmatter keeps its format. */
export function withOrigin(page: string, origin: Origin | null): string {
  const current = readOrigin(page);
  if (!origin || !current || JSON.stringify(current) === JSON.stringify(origin)) return page;
  const { yaml, body } = splitFrontmatter(page);
  const doc = YAML.parseDocument(yaml!);
  if (origin.sources.length > 0) doc.set('sources', origin.sources);
  else doc.delete('sources');
  if (origin.assets !== undefined) doc.set('assets', origin.assets);
  else doc.delete('assets');
  return `---\n${doc.toString({ flowCollectionPadding: false })}---\n${body}`;
}

/** Sources a manual edit added to or removed from a page. */
export interface SourceEdits {
  added: SourceReference[];
  removed: string[];
}

export function sourceEdits(before: Origin | null, after: Origin | null): SourceEdits | undefined {
  if (!before || !after) return undefined;
  const missingIn = (list: SourceReference[]) => (s: SourceReference) => !list.some((other) => other.resource === s.resource);
  const added = after.sources.filter(missingIn(before.sources));
  const removed = before.sources.filter(missingIn(after.sources)).map((s) => s.resource);
  return added.length + removed.length > 0 ? { added, removed } : undefined;
}

export function applySourceEdits(origin: Origin | null, edits?: SourceEdits): Origin | null {
  if (!origin || !edits) return origin;
  const kept = origin.sources.filter((s) => !edits.removed.includes(s.resource));
  return { ...origin, sources: [...kept, ...edits.added.filter((a) => !kept.some((s) => s.resource === a.resource))] };
}

export interface SourcesReport {
  missing: boolean;
  /** Sources whose file does not exist. */
  dead: string[];
  fixable: { missing: boolean; dead: boolean };
  /** The page with what can be repaired without a model. Dead sources without a clear match are kept. */
  text: string;
}

/** Checks the sources of a page. Null if its frontmatter is not valid, which is a problem of its own. */
export function checkSources(content: string, fileRel: string, files: BundleFiles): SourcesReport | null {
  const origin = readOrigin(content);
  if (!origin) return null;
  const isSummary = fileRel.startsWith('summaries/');
  const assets = Array.isArray(origin.assets) ? origin.assets.map(String) : [];
  const report: SourcesReport = { missing: origin.sources.length === 0, dead: [], fixable: { missing: false, dead: false }, text: content };

  let sources = origin.sources;
  if (report.missing && isSummary && assets.length > 0) {
    sources = assets.map((a) => ({ resource: toBundlePath(a), title: path.posix.basename(a) }));
    report.fixable.missing = true;
  }
  const moved = new Map<string, string>();
  const dead = (resource: string) => {
    const rel = toBundlePath(resource).slice(1);
    if (/^[a-z][a-z\d+.-]*:/i.test(resource) || files.paths.has(rel.normalize('NFC'))) return false;
    const found = findTarget(rel, fileRel, files);
    if (found) moved.set(toBundlePath(resource), `/${found}`);
    return true;
  };
  report.dead = [...new Set([...sources.map((s) => s.resource), ...(isSummary ? assets.map(toBundlePath) : [])])].filter(dead);
  report.fixable.dead = moved.size > 0;

  if (report.fixable.missing || report.fixable.dead) {
    const repaired = sources.map((s) => {
      const target = moved.get(toBundlePath(s.resource));
      return target ? { ...s, resource: target, title: path.posix.basename(target, target.startsWith('/summaries/') ? '.md' : '') } : s;
    });
    report.text = withOrigin(content, {
      sources: repaired.filter((s, i) => repaired.findIndex((other) => other.resource === s.resource) === i),
      assets: Array.isArray(origin.assets)
        ? [...new Set(assets.map((a) => (moved.has(toBundlePath(a)) ? `wiki${moved.get(toBundlePath(a))}` : a)))]
        : origin.assets,
    });
  }
  return report;
}
