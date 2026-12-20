/**
 * Page checks of a vault: `plugins/checks/<collection>.ts` (or `.js`) checks the cards of a collection,
 * `plugins/checks/summaries.ts` the summaries. They run after a page is generated and in `mm lint`.
 */
import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import YAML from 'yaml';
import { Level, type Check, type Finding } from '../commands/assets/checks/types.js';
import { logger } from '../utils/logger.js';
import { isNonRecoverableError } from '../utils/openai-api.js';
import { splitFrontmatter } from './okf.js';
import { parseYamlMapping } from './yaml-repair.js';

export { Level };
export type { Check, Finding };

const log = logger.withTag('checks');

const SUMMARIES = 'summaries';
/** Support files written by `mm init`, not a check. */
const TYPES = 'types.js';
const CHECK_TIMEOUT_MS = 5_000;

export interface CheckResult {
  /** Problems of the page as it was saved. */
  findings: Finding[];
  /** Number of times the model was asked to correct the page. */
  redos: number;
}

export const countRedo = (findings: Finding[]) => findings.filter((f) => f.level === Level.Redo).length;

const checksDir = (root: string) => path.join(root, 'plugins', 'checks');

/** Check files of a vault by collection name. */
function listCheckFiles(root: string): { name: string; file: string }[] {
  const dir = checksDir(root);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /\.(ts|js)$/.test(f) && !f.endsWith('.d.ts') && f !== TYPES && !f.startsWith('.'))
    .sort()
    .map((f) => ({ name: f.replace(/\.(ts|js)$/, '').normalize('NFC'), file: path.join(dir, f) }));
}

async function importCheck(file: string): Promise<Check> {
  // The query loads the file again after it was edited, which matters for watch mode
  const { mtimeMs, size } = fs.statSync(file);
  const module = await import(`${pathToFileURL(file).href}?v=${mtimeMs}-${size}`);
  if (typeof module.default !== 'function') throw new Error('It must export a function as default');
  return module.default;
}

/** Loads the check for a collection, or for summaries if there is none given. Null if the vault has none. */
export async function loadCheck(root: string, collection?: string): Promise<Check | null> {
  const name = (collection ?? SUMMARIES).normalize('NFC');
  const found = listCheckFiles(root).find((c) => c.name === name);
  return found ? importCheck(found.file) : null;
}

export interface CheckFileProblem {
  /** Vault-relative path of the check file. */
  path: string;
  message: string;
  severity: 'error' | 'warning';
}

/** Finds check files that cannot be used. */
export async function validateChecks(root: string): Promise<CheckFileProblem[]> {
  const problems: CheckFileProblem[] = [];
  const seen = new Set<string>();
  for (const { name, file } of listCheckFiles(root)) {
    const add = (severity: CheckFileProblem['severity'], message: string) =>
      problems.push({ path: path.relative(root, file).replace(/\\/g, '/'), message, severity });
    if (seen.has(name)) add('error', `There is a .ts and a .js check for '${name}'`);
    seen.add(name);
    if (name !== SUMMARIES && !fs.existsSync(path.join(root, 'plugins', 'collections', name))) {
      add('warning', `Never used: there is no collection '${name}'`);
    }
    try {
      await importCheck(file);
    } catch (e: any) {
      add('error', `The check cannot be loaded: ${e.message}`);
    }
  }
  return problems;
}

/** How often the model is asked to correct a page (`checks.max_redos` in config.yml, default 1). */
export function loadMaxRedos(root: string): number {
  try {
    const value = YAML.parse(fs.readFileSync(path.join(root, 'config', 'config.yml'), 'utf8'))?.checks?.max_redos;
    return Number.isInteger(value) && value >= 0 ? value : 1;
  } catch {
    return 1;
  }
}

function toFindings(result: unknown): Finding[] {
  if (result === false) return [];
  const list = Array.isArray(result) ? result : [result];
  for (const finding of list) {
    if (!Object.values(Level).includes(finding?.level) || typeof finding.message !== 'string') {
      throw new Error('It must return false or findings with a level (Level.Redo or Level.Warn) and a message');
    }
  }
  return list;
}

/**
 * Runs a check on the text of a page. A check that crashes is a bug in the check, not in the page, so it
 * becomes a warning and never costs a model call. Pages without valid frontmatter are not checked.
 */
export async function runCheck(check: Check, page: { path: string; collection?: string; text: string }): Promise<Finding[]> {
  const { yaml, body } = splitFrontmatter(page.text);
  let frontmatter: Record<string, any>;
  try {
    frontmatter = parseYamlMapping(yaml ?? '');
  } catch {
    return [];
  }
  const name = String(frontmatter.title || path.basename(page.path, '.md'));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`No result after ${CHECK_TIMEOUT_MS / 1000} s`)), CHECK_TIMEOUT_MS);
    });
    const result = (async () => check({ name, collection: page.collection, path: page.path, frontmatter, body }))();
    return toFindings(await Promise.race([result, timeout]));
  } catch (e: any) {
    return [{ level: Level.Warn, message: `The check crashed: ${e?.message ?? e}` }];
  } finally {
    clearTimeout(timer);
  }
}

/** Hint for the model what to correct. It is sent together with the page and its sources. */
export function redoInstruction(findings: Finding[]): string {
  return `The page does not pass these checks:
${findings.filter((f) => f.level === Level.Redo).map((f) => `- ${f.message}`).join('\n')}

Fix these problems and return the complete page again, with frontmatter and in the same format.
Take facts only from the sources you were given. Keep everything else as it is and do not shorten the page.`;
}

/**
 * Checks a generated page and asks the model to correct it while there are `redo` findings, at most
 * `maxRedos` times. Returns the best version: a page that still fails is kept and reported by `mm lint`.
 */
export async function checkAndRedo<T extends { text: string }>(options: {
  root: string;
  collection?: string;
  path: string;
  page: T;
  /** Asks the model for a corrected version of `current`. */
  redo: (instruction: string, current: T) => Promise<T>;
  maxRedos?: number;
}): Promise<{ page: T; result: CheckResult }> {
  const { root, collection } = options;
  let page = options.page;
  let check: Check | null;
  try {
    check = await loadCheck(root, collection);
  } catch (e: any) {
    log.error(`The check for ${collection ?? SUMMARIES} cannot be loaded: ${e.message}`);
    check = null;
  }
  if (!check) return { page, result: { findings: [], redos: 0 } };

  const run = (text: string) => runCheck(check, { path: options.path, collection, text });
  const maxRedos = options.maxRedos ?? loadMaxRedos(root);
  let findings = await run(page.text);
  let redos = 0;
  while (countRedo(findings) > 0 && redos < maxRedos) {
    redos++;
    const reasons = findings.filter((f) => f.level === Level.Redo).map((f) => f.message).join('; ');
    log.info(`${options.path} failed its check, asking the model to correct it (${redos}/${maxRedos}): ${reasons}`);
    try {
      const next = await options.redo(redoInstruction(findings), page);
      const nextFindings = await run(next.text);
      if (countRedo(nextFindings) <= countRedo(findings)) {
        page = next;
        findings = nextFindings;
      }
    } catch (e: any) {
      if (isNonRecoverableError(e)) throw e;
      log.warn(`${options.path} could not be corrected: ${e.message}`);
      break;
    }
  }
  logFindings(options.path, findings);
  return { page, result: { findings, redos } };
}

function logFindings(pagePath: string, findings: Finding[]): void {
  for (const { level, message } of findings) {
    log.warn(`${pagePath}: ${message}${level === Level.Redo ? ' (still fails; `mm lint` reports it)' : ''}`);
  }
}

/** Checks a page and only logs the findings. Used for manual edits, which are never changed. */
export async function checkAndWarn(root: string, pagePath: string, text: string): Promise<void> {
  const match = pagePath.match(/^wiki\/(?:summaries|collections\/([^/]+))\/[^/]+$/);
  if (!match || path.basename(pagePath) === 'index.md') return;
  try {
    const check = await loadCheck(root, match[1]);
    if (!check) return;
    for (const { message } of await runCheck(check, { path: pagePath, collection: match[1], text })) {
      log.warn(`${pagePath}: ${message}`);
    }
  } catch (e: any) {
    log.error(`The check for ${match[1] ?? SUMMARIES} cannot be loaded: ${e.message}`);
  }
}
