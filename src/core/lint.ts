/**
 * Finds wiki pages that are broken, incomplete or missing. Only reads files; never calls a model.
 */
import * as fs from 'fs';
import * as path from 'path';
import { toSafeFilename } from '../utils/fs-utils.js';
import { parseSchema } from '../utils/schema-parser.js';
import { Check, Level, loadCheck, runCheck, validateChecks } from './checks.js';
import { filterCompanionFiles } from './compiler-engine.js';
import { checkLinks, loadBundleFiles, BundleFiles } from './links.js';
import { ENGINE_FIELDS, splitFrontmatter } from './okf.js';
import { isRetryable, loadPendingEntities } from './pending-entities.js';
import { checkSources, summaryAssets } from './sources.js';
import { parseYamlMapping } from './yaml-repair.js';

export const LINT_CATEGORIES = {
  yaml: 'Frontmatter is missing or not valid YAML',
  metadata: 'Frontmatter fields are missing',
  sources: 'Sources are missing or do not exist',
  links: 'Links lead nowhere',
  checks: 'Page fails a check in plugins/checks',
  cutoff: 'Text looks cut off (a guess)',
  queued: 'Entity card failed to compile',
  unsummarized: 'Archived file has no summary',
} as const;

export type LintCategory = keyof typeof LINT_CATEGORIES;

export interface LintIssue {
  category: LintCategory;
  /** Only errors make `mm lint` fail. A hint is work the next `mm sync` does anyway. */
  severity: 'error' | 'warning' | 'hint';
  /** Vault-relative path of the page, of the archived file for `unsummarized`, or of a broken check file. */
  path: string;
  message: string;
  /** Whether --fix can repair it. Unset: depends on the category. */
  fixable?: boolean;
}

export interface WikiPage {
  /** Vault-relative path. */
  path: string;
  /** Collection of an entity card; undefined for summaries. */
  collection?: string;
}

interface PageSchema {
  required: string[];
  requiredLists: string[];
  hasModelFields: boolean;
}

/** Same text can be stored composed or decomposed (macOS file names), which matters for umlauts. */
export const normalizePath = (p: string) => p.replace(/\\/g, '/').normalize('NFC');

function readSchemaFile(file: string): PageSchema {
  const schema: PageSchema = { required: [], requiredLists: [], hasModelFields: false };
  if (!fs.existsSync(file)) return schema;
  try {
    for (const field of parseSchema(fs.readFileSync(file, 'utf8')).fields) {
      if (/[.[]/.test(field.key) || ENGINE_FIELDS.includes(field.key)) continue;
      schema.hasModelFields = true;
      if (field.requirement.toLowerCase() !== 'required') continue;
      schema.required.push(field.key);
      if (/array|list/i.test(field.type)) schema.requiredLists.push(field.key);
    }
  } catch {
    // Broken schemas are reported by check-plugins
  }
  return schema;
}

/** Fields the model has to fill in for summaries (no argument) or the cards of a collection. */
export function loadPageSchema(root: string, collection?: string): PageSchema {
  const plugins = path.join(root, 'plugins', 'collections');
  if (collection) return readSchemaFile(path.join(plugins, collection, 'schema.yml'));
  const files = [path.join(root, 'config', 'summary', 'schema.yml')];
  if (fs.existsSync(plugins)) {
    for (const name of fs.readdirSync(plugins)) files.push(path.join(plugins, name, 'summary-schema-extension.yml'));
  }
  const all = files.map(readSchemaFile);
  return {
    required: [...new Set(all.flatMap((s) => s.required))],
    requiredLists: [...new Set(all.flatMap((s) => s.requiredLists))],
    hasModelFields: all.some((s) => s.hasModelFields),
  };
}

/** Summaries and entity cards, without generated indexes and clouds. */
export function listPages(root: string): WikiPage[] {
  const pages: WikiPage[] = [];
  const add = (dir: string, collection?: string) => {
    const full = path.join(root, dir);
    if (!fs.existsSync(full)) return;
    for (const name of fs.readdirSync(full).sort()) {
      if (!name.endsWith('.md') || name.startsWith('.') || name === 'index.md') continue;
      if (collection && (name === `${collection}-cloud.md` || name === `${collection}-cloud-fullscreen.md`)) continue;
      pages.push({ path: `${dir}/${name}`, collection });
    }
  };
  add('wiki/summaries');
  const collections = path.join(root, 'wiki', 'collections');
  if (fs.existsSync(collections)) {
    for (const entry of fs.readdirSync(collections, { withFileTypes: true })) {
      if (entry.isDirectory()) add(`wiki/collections/${entry.name}`, entry.name);
    }
  }
  return pages;
}

/** Why the text of a page looks incomplete, or null. Prefers missing a case over a false alarm. */
export function cutOffReason(body: string): string | null {
  const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const last = lines.at(-1);
  if (!last) return 'The page has no text';
  if (lines.filter((l) => /^(```|~~~)/.test(l)).length % 2 === 1) return 'A code block is not closed';
  if (/^#{1,6}\s/.test(last)) return 'The page ends with a heading';
  if (/(?:[,(\[„]|\p{L}-)$/u.test(last) || /\[[^\]]*$|\]\([^)]*$/.test(last) || (last.match(/\*\*/g) ?? []).length % 2 === 1) {
    return 'The page ends in the middle of a sentence';
  }
  return null;
}

function findUnsummarized(root: string, summaries: string[]): LintIssue[] {
  const covered = new Set(summaries.flatMap(summaryAssets).map(normalizePath));
  const assetsDir = path.join(root, 'wiki', 'assets');
  if (!fs.existsSync(assetsDir)) return [];
  const issues: LintIssue[] = [];
  const coveredLater = new Set<string>();
  // Newest first: a file that was dropped again later replaced the summary of the older copy
  for (const date of fs.readdirSync(assetsDir).filter((d) => /^\d{8}-\d{6}$/.test(d)).sort().reverse()) {
    const processed = path.join(assetsDir, date, 'processed');
    if (!fs.existsSync(processed)) continue;
    const { filesToProcess } = filterCompanionFiles(fs.readdirSync(processed).filter((f) => !f.startsWith('.')));
    for (const file of filesToProcess) {
      const assetPath = `wiki/assets/${date}/processed/${file}`;
      const name = normalizePath(file);
      if (covered.has(normalizePath(assetPath))) {
        coveredLater.add(name);
      } else if (!coveredLater.has(name) && !fs.existsSync(path.join(root, 'inbox', file))) {
        issues.push({ category: 'unsummarized', severity: 'error', path: assetPath, message: 'No summary was made from this file' });
      }
    }
  }
  return issues;
}

/** Checks the frontmatter and text of one page. */
function lintPage(page: WikiPage, content: string, schema: PageSchema): LintIssue[] {
  const issues: LintIssue[] = [];
  const add = (category: LintCategory, severity: LintIssue['severity'], message: string) =>
    issues.push({ category, severity, path: page.path, message });

  const { yaml, body } = splitFrontmatter(content);
  if (yaml === null) {
    add('yaml', 'error', 'No frontmatter');
  } else {
    try {
      const fm = parseYamlMapping(yaml);
      const missing = schema.required.filter((key) => fm[key] === undefined || fm[key] === null);
      if (schema.hasModelFields && Object.keys(fm).every((key) => ENGINE_FIELDS.includes(key))) {
        add('metadata', 'error', 'All fields from the model are missing');
      } else if (missing.length > 0) {
        add('metadata', 'warning', `Missing: ${missing.join(', ')}`);
      }
    } catch (e: any) {
      add('yaml', 'error', e.message.split('\n')[0].replace(/:$/, ''));
    }
  }
  const cutOff = cutOffReason(body);
  if (cutOff) add('cutoff', 'warning', cutOff);
  return issues;
}

const listed = (items: string[]) => items.slice(0, 5).join(', ') + (items.length > 5 ? ` and ${items.length - 5} more` : '');

/** Checks where the sources and links of one page lead. */
function lintReferences(page: WikiPage, content: string, files: BundleFiles): LintIssue[] {
  const issues: LintIssue[] = [];
  const add = (category: LintCategory, severity: LintIssue['severity'], message: string, fixable: boolean) =>
    issues.push({ category, severity, path: page.path, message, fixable });
  const rel = page.path.slice('wiki/'.length);

  const sources = checkSources(content, rel, files);
  if (sources?.missing) add('sources', 'warning', 'The page names no sources', sources.fixable.missing);
  if (sources && sources.dead.length > 0) add('sources', 'error', `Do not exist: ${listed(sources.dead)}`, sources.fixable.dead);

  const links = checkLinks(splitFrontmatter(content).body, rel, files);
  if (links.broken.length > 0) add('links', 'error', `Files do not exist: ${listed(links.broken)}`, links.fixable.broken);
  if (links.unresolved.length > 0) {
    add('links', 'warning', `No page with this name: ${listed(links.unresolved.map((n) => `[[${n}]]`))}`, links.fixable.unresolved);
  }
  return issues;
}

/** Whether `mm lint --fix` can do something about a problem. */
export function isFixable(issue: LintIssue): boolean {
  if (issue.fixable !== undefined) return issue.fixable;
  return issue.category !== 'checks' || (issue.severity === 'error' && issue.path.startsWith('wiki/'));
}

/** Checks all summaries, entity cards, queued cards and archived files of a vault. */
export async function lintVault(root: string): Promise<LintIssue[]> {
  const issues: LintIssue[] = (await validateChecks(root)).map((p) => ({ category: 'checks', ...p }));
  const checks = new Map<string | undefined, Check | null>();
  const schemas = new Map<string | undefined, PageSchema>();
  const summaries: string[] = [];
  const files = loadBundleFiles(path.join(root, 'wiki'));
  for (const page of listPages(root)) {
    const content = fs.readFileSync(path.join(root, page.path), 'utf8');
    if (!page.collection) summaries.push(content);
    if (!schemas.has(page.collection)) schemas.set(page.collection, loadPageSchema(root, page.collection));
    issues.push(...lintPage(page, content, schemas.get(page.collection)!), ...lintReferences(page, content, files));
    // A check that cannot be loaded is already reported above
    if (!checks.has(page.collection)) checks.set(page.collection, await loadCheck(root, page.collection).catch(() => null));
    const check = checks.get(page.collection);
    if (!check) continue;
    for (const { level, message } of await runCheck(check, { path: page.path, collection: page.collection, text: content })) {
      issues.push({ category: 'checks', severity: level === Level.Redo ? 'error' : 'warning', path: page.path, message });
    }
  }
  for (const entry of loadPendingEntities(root)) {
    issues.push({
      category: 'queued',
      severity: isRetryable(entry) ? 'hint' : 'error',
      path: `wiki/collections/${entry.collection}/${toSafeFilename(entry.name)}`,
      message: `${isRetryable(entry) ? 'Compiled on the next sync' : 'No longer retried by sync'}: ${entry.error.split('\n')[0]}`,
    });
  }
  issues.push(...findUnsummarized(root, summaries));
  return issues;
}
