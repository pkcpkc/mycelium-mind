/**
 * Corrects single lines of a page. Used for findings that name the wrong texts, so the model never has to
 * write the rest of the page again.
 */
import * as fs from 'fs';
import * as path from 'path';
import { cleanMarkdownResponse } from '../utils/fs-utils.js';
import { logger } from '../utils/logger.js';
import { callAgenticModel, isNonRecoverableError } from '../utils/openai-api.js';
import {
  checkAndRedo, countProblems, loadCheck, loadMaxRedos, logFindings, pageFindings, redoTexts, runCheck, textsPattern,
  type CheckResult, type Finding,
} from './checks.js';
import { ENGINE_FIELDS, splitFrontmatter } from './okf.js';
import { parseYamlMapping } from './yaml-repair.js';

const log = logger.withTag('checks');

const PASSAGES = 3;
const PASSAGE_CHARS = 1_500;
/** Words a correction may be longer than the texts it replaces. */
const EXTRA_WORDS = 4;

const PROMPT = `You correct single lines of a wiki page. Replace the wrong texts named below with what fits the meaning and grammar of the sentence, in the language of the page.

- The result must be a correct sentence. If it is complete without a wrong text, remove the text instead of replacing it.
- If a wrong text is a foreign word, translate what it means. Do not guess a different or more specific meaning. Use the source passages to find the usual term.
- Letters attached to a wrong text usually belong to a compound word and must be kept.
- Change a word next to a wrong text only if the grammar requires it.
- If other words of the line slipped in from another language, translate them too. Keep names, quotations and technical terms.
- Keep everything else exactly as it is: wording, numbers, citations, links, Markdown, YAML keys, quotes and indentation.
- Output only the corrected line, without explanation, quotes or code fences.`;

const words = (text: string) => text.match(/\S+/g) ?? [];
const plain = (word: string) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').toLowerCase();

/** Occurrences from which a word of the archived files can be part of a compound. */
const MIN_OCCURRENCES = 5;
const MIN_PART_LENGTH = 4;
/** Below this number of words, a missing word says nothing. */
const MIN_CORPUS_WORDS = 200_000;
/** Common English words used less often than once in this many words do not belong to the language of the files. */
const ENGLISH_RATE = 50_000;
const ENGLISH = new Set(
  ('a about after against all although and any are as at be because been before being between both but by can could did does due during ' +
    'each even for from further had has have however if into is it its more most must no not of on only or other our out over same ' +
    'should since some such than that the their them then there therefore these they this those through to under until upon was were ' +
    'when where whereas whereby whether which while who whose will with within without would').split(' ')
);

/** Tells whether a word (lower case, without punctuation) most likely is a slip of the model. */
export type IsStrayWord = (word: string) => boolean;

const strayWordsCache = new Map<string, { files: number; isStray: IsStrayWord | null }>();

/** loadStrayWords, but only read again after files were added, because it takes a while in large vaults. */
function strayWordsOf(root: string): IsStrayWord | null {
  const assets = path.join(root, 'wiki', 'assets');
  const files = fs.existsSync(assets) ? fs.readdirSync(assets).length : 0;
  let cached = strayWordsCache.get(root);
  if (cached?.files !== files) {
    cached = { files, isStray: loadStrayWords(root) };
    strayWordsCache.set(root, cached);
  }
  return cached!.isStray;
}

/**
 * Compares words with the archived source files of a vault. A word is stray if the files never use it and it
 * is no compound of words they do use, or if it is a common English word that is rare in them. Null if
 * there is too little text to tell.
 */
export function loadStrayWords(root: string): IsStrayWord | null {
  const assets = path.join(root, 'wiki', 'assets');
  if (!fs.existsSync(assets)) return null;
  const counts = new Map<string, number>();
  let total = 0;
  for (const date of fs.readdirSync(assets).filter((d) => /^\d{8}-\d{6}$/.test(d))) {
    const dir = path.join(assets, date, 'processed');
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir).filter((f) => /\.(md|txt)$/.test(f))) {
      for (const word of words(fs.readFileSync(path.join(dir, file), 'utf8'))) {
        const key = plain(word);
        counts.set(key, (counts.get(key) ?? 0) + 1);
        total++;
      }
    }
  }
  if (total < MIN_CORPUS_WORDS) return null;

  const isCommon = (word: string) => (counts.get(word) ?? 0) >= MIN_OCCURRENCES;
  /** Such as "schuldübernahme" or, with a linking s, "zweckbindungsverbot". */
  const isCompound = (word: string): boolean => {
    for (let k = MIN_PART_LENGTH; k <= word.length - MIN_PART_LENGTH; k++) {
      const start = word.slice(0, k);
      if (!isCommon(start) && !(start.endsWith('s') && isCommon(start.slice(0, -1)))) continue;
      if (isCommon(word.slice(k)) || isCompound(word.slice(k))) return true;
    }
    return false;
  };
  return (word) => {
    const count = counts.get(word) ?? 0;
    if (ENGLISH.has(word)) return count < total / ENGLISH_RATE;
    return count === 0 && !word.split('-').every((part) => isCommon(part) || isCompound(part));
  };
}

/** Which words were replaced, for log lines and the next attempt, e.g. `: "Urteil" -> "Beschluss"`. */
function changedWords(old: string[], next: string[], free: boolean[]): string {
  // Longest common subsequence
  const length = Array.from({ length: old.length + 1 }, () => new Array<number>(next.length + 1).fill(0));
  for (let i = old.length - 1; i >= 0; i--) {
    for (let j = next.length - 1; j >= 0; j--) {
      length[i][j] = old[i] === next[j] ? length[i + 1][j + 1] + 1 : Math.max(length[i + 1][j], length[i][j + 1]);
    }
  }
  const changes: string[] = [];
  for (let i = 0, j = 0; i < old.length || j < next.length; ) {
    const [fromI, fromJ] = [i, j];
    while ((i < old.length || j < next.length) && !(i < old.length && j < next.length && old[i] === next[j])) {
      if (j >= next.length || (i < old.length && length[i + 1][j] >= length[i][j + 1])) i++;
      else j++;
    }
    const allowed = i > fromI && free.slice(fromI, i).every(Boolean);
    if ((i > fromI || j > fromJ) && !allowed) changes.push(`"${old.slice(fromI, i).join(' ')}" -> "${next.slice(fromJ, j).join(' ')}"`);
    i++;
    j++;
  }
  return changes.length > 0 ? `: ${changes.slice(0, 3).join(', ')}` : '';
}

const MARKER = '[line to correct]';

/**
 * What the model sees around a line: the title and, for the text, the nearest heading and the paragraphs before
 * and after. For frontmatter it is the whole field, because long values are wrapped in the middle of a sentence.
 */
export function lineContext(lines: string[], i: number): string {
  const bodyStart = splitFrontmatter(lines.join('\n')).frontmatterBlock.split('\n').length - 1;
  const title = lines.slice(bodyStart).find((l) => l.startsWith('# ')) ?? '';
  if (i < bodyStart) {
    const isKey = (line: string) => /^[^\s#-]/.test(line);
    let start = i;
    while (start > 1 && !isKey(lines[start])) start--;
    let end = i + 1;
    // The last line of the block is its closing `---`
    while (end < bodyStart - 1 && !isKey(lines[end])) end++;
    return [
      title,
      '',
      'Frontmatter field (long values are wrapped, so the line can start or end in the middle of a sentence):',
      ...lines.slice(start, i),
      MARKER,
      ...lines.slice(i + 1, end),
    ].join('\n');
  }
  const isHeading = (line: string) => /^#{1,6}\s/.test(line);
  const before = lines.slice(bodyStart, i).filter((l) => l.trim());
  const heading = before.filter(isHeading).at(-1);
  const previous = before.at(-1);
  const next = lines.slice(i + 1).find((l) => l.trim());
  return [...new Set([title, heading ?? '', previous ?? '', MARKER, next ?? ''])].filter(Boolean).join('\n\n');
}

/** Indexes of the lines with a wrong text, without frontmatter fields the engine writes itself. */
export function damagedLines(text: string, texts: string[]): number[] {
  const pattern = textsPattern(texts);
  if (!pattern) return [];
  const bodyStart = splitFrontmatter(text).frontmatterBlock.split('\n').length - 1;
  let field = '';
  return text.split('\n').flatMap((line, i) => {
    if (i < bodyStart) field = line.match(/^([^\s#:-][^:]*):/)?.[1] ?? field;
    const editable = i >= bodyStart || !ENGINE_FIELDS.includes(field);
    return editable && line.match(pattern) ? [i] : [];
  });
}

/**
 * Why `next` is not an acceptable correction of the line `old`, or null. Only wrong texts, the words next to them and stray words may change.
 */
export function rejectReason(old: string, next: string, texts: string[], isStrayWord: IsStrayWord = () => false): string | null {
  if (!next.trim()) return 'the answer is empty';
  if (next.includes('\n')) return 'the answer has more than one line';
  const pattern = textsPattern(texts);
  if (!pattern) return 'there is nothing to correct';

  // Words with digits, links or Markdown inside are never stray
  const isStray = (word: string) => /^[\p{L}-]+$/u.test(plain(word)) && isStrayWord(plain(word));
  const prefix = /^\s*(?:(?:[-*+>]|\d+\.|#+)\s+)*(?:[\p{L}_][\p{L}\p{N}_-]*:\s)?/u;
  const start = old.match(prefix)![0];
  if (!start.match(pattern) && next.match(prefix)![0] !== start) return 'the start of the line was changed';

  const numbers = (text: string) => (text.match(/\d+/g) ?? []).sort().join(' ');
  if (!texts.some((t) => /\d/.test(t)) && numbers(old) !== numbers(next)) return 'numbers were changed';
  const targets = (text: string) => (text.match(/\]\([^)]*\)/g) ?? []).join(' ');
  if (!targets(old).match(pattern) && targets(old) !== targets(next)) return 'a link target was changed';
  for (const mark of ['[[', ']]', '](', '**', '`', '"', '|']) {
    if (!texts.some((t) => t.includes(mark)) && old.split(mark).length !== next.split(mark).length) {
      return `the number of ${mark} was changed`;
    }
  }

  const spans = [...old.matchAll(pattern)].map((m) => [m.index, m.index + m[0].length]);
  const all = [...old.matchAll(/\S+/g)].map((m) => ({ word: m[0], from: m.index, to: m.index + m[0].length }));
  const wrong = all.map(({ from, to }) => spans.some(([a, b]) => a < to && b > from));

  // Letters next to the wrong text may change (Ferne交通störung -> Fernverkehrsstörung), so compare the far ends
  const lower = next.toLowerCase();
  for (const { word } of all.filter((_, i) => wrong[i])) {
    const parts = word.split(pattern);
    for (const [k, part] of parts.entries()) {
      const letters = part.match(/\p{L}+/gu) ?? [];
      const before = letters.at(-1);
      const after = letters[0];
      if (before && k < parts.length - 1 && before.length >= 4 && !lower.includes(before.slice(0, 4).toLowerCase())) return `"${before}" is missing`;
      if (after && k > 0 && after.length >= 5 && !lower.includes(after.slice(-5).toLowerCase())) return `"${after}" is missing`;
    }
  }

  // The other words have to be there, in the same order and with nothing in between
  const fixed = words(next);
  const free = all.map(({ word }, i) => wrong[i - 1] || wrong[i] || wrong[i + 1] || isStray(word));
  /** Numbers of words of `next` that can match the words handled so far. */
  let ends = new Set([0]);
  for (let i = 0; i < all.length; ) {
    const from = i;
    if (!free[i]) {
      ends = new Set([...ends].filter((end) => fixed[end] === all[i].word).map((end) => end + 1));
      i++;
      continue;
    }
    while (i < all.length && free[i]) i++;
    const nearDamage = wrong.slice(Math.max(0, from - 1), i + 1).some(Boolean);
    const [min, max] = nearDamage ? [0, i - from + EXTRA_WORDS] : [1, i - from + 1];
    const reached = new Set<number>();
    for (const end of ends) for (let n = min; n <= max && end + n <= fixed.length; n++) reached.add(end + n);
    ends = reached;
  }
  if (!ends.has(fixed.length)) return `other words of the line were changed${changedWords(all.map((w) => w.word), fixed, free)}`;
  return null;
}

/** Structure of parsed YAML without its texts, to notice damaged frontmatter. */
function shape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shape);
  if (value && typeof value === 'object') return Object.entries(value).map(([key, v]) => [key, shape(v)]);
  return value === null ? 'null' : typeof value;
}

function frontmatterShape(text: string): string {
  try {
    return JSON.stringify(shape(parseYamlMapping(splitFrontmatter(text).yaml ?? '')));
  } catch {
    return 'invalid';
  }
}

/** Paragraphs of the sources that share the most words with the line. */
export function passages(sources: string, line: string, texts: string[]): string {
  const pattern = textsPattern(texts)!;
  const wanted = new Set(words(line.replace(pattern, ' ')).map(plain).filter((w) => w.length > 4));
  return sources
    .split(/\n+/)
    .map((paragraph) => ({ paragraph, score: new Set(words(paragraph).map(plain).filter((w) => wanted.has(w))).size }))
    .filter(({ paragraph, score }) => score > 0 && !paragraph.match(pattern))
    .sort((a, b) => b.score - a.score)
    .slice(0, PASSAGES)
    .map(({ paragraph }) => paragraph.slice(0, PASSAGE_CHARS))
    .join('\n');
}

export interface LineFixResult {
  text: string;
  findings: Finding[];
  /** Number of times the model was asked. */
  calls: number;
  /** Lines that are still wrong, with the reason. */
  left: string[];
}

/**
 * Corrects the lines with texts named by `Level.Redo` findings, each in at most `attempts` calls. An answer
 * is only used if the rest of the line is unchanged and the check finds fewer problems.
 */
export async function fixLines(options: {
  /** Path of the page, for log lines. */
  label: string;
  text: string;
  findings: Finding[];
  sources: string;
  check: (text: string) => Promise<Finding[]>;
  attempts: number;
  /** See loadStrayWords. Words of `sources` are never stray. */
  strayWords?: IsStrayWord | null;
}): Promise<LineFixResult> {
  const { label, sources, check, attempts } = options;
  let { text, findings } = options;
  const { strayWords } = options;
  const sourceWords = new Set(strayWords ? words(sources).map(plain) : []);
  const isStrayWord = (word: string) => !!strayWords?.(word) && !sourceWords.has(word);
  let calls = 0;
  const left: string[] = [];
  const damaged = damagedLines(text, redoTexts(findings));
  if (damaged.length === 0 && countProblems(text, findings) > pageFindings(text, findings).length) {
    left.push('the wrong texts are only in fields written by mm, such as title or sources');
  }

  for (const i of damaged) {
    let reason: string | null = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const texts = redoTexts(findings);
      const lines = text.split('\n');
      const old = lines[i];
      const wrong = [...new Set(old.match(textsPattern(texts) ?? /$^/g) ?? [])];
      if (wrong.length === 0) break;
      const messages = findings.filter((f) => f.texts?.some((t) => wrong.includes(t))).map((f) => `- ${f.message}`);
      let answer: string;
      calls++;
      try {
        answer = await callAgenticModel([
          { role: 'system', content: PROMPT },
          {
            role: 'user',
            content: [
              `Context (do not output):\n${lineContext(lines, i)}`,
              `Source passages (do not output):\n${passages(sources, old, wrong) || '(none)'}`,
              ...(messages.length > 0 ? [`Failed checks of the page:\n${messages.join('\n')}`] : []),
              ...(reason ? [`Your previous answer was rejected: ${reason}.`] : []),
              `Wrong texts in the line: ${wrong.join(', ')}`,
              `Line to correct:\n${old}`,
            ].join('\n\n'),
          },
        ], { retryTruncated: false });
      } catch (e: any) {
        if (isNonRecoverableError(e)) throw e;
        reason = `the request failed: ${e.message}`;
        if (e.truncated) continue;
        // The call was already repeated, so the next lines would most likely fail too
        left.push(`line ${i + 1} and later: ${reason}`);
        return { text, findings, calls, left };
      }

      // Models tend to drop the indentation, which is safe to restore
      const next = old.match(/^\s*/)![0] + cleanMarkdownResponse(answer) + old.slice(old.trimEnd().length);
      reason = rejectReason(old, next, wrong, isStrayWord);
      if (!reason) {
        const candidate = [...lines.slice(0, i), next, ...lines.slice(i + 1)].join('\n');
        if (frontmatterShape(candidate) !== frontmatterShape(text)) {
          reason = 'the frontmatter would be damaged';
        } else {
          const nextFindings = await check(candidate);
          const rest = next.match(textsPattern([...texts, ...redoTexts(nextFindings)])!);
          if (countProblems(candidate, nextFindings) < countProblems(text, findings)) {
            text = candidate;
            findings = nextFindings;
          } else {
            reason = 'the page has as many problems as before';
          }
          if (rest) reason = `the line still contains ${[...new Set(rest)].join(', ')}`;
        }
      }
      if (!reason) break;
      log.info(`${label}, line ${i + 1}: correction ${attempt}/${attempts} was not complete: ${reason}`);
    }
    if (reason) left.push(`line ${i + 1}: ${reason}`);
  }
  return { text, findings, calls, left };
}

/** How often the model is asked to correct one line. */
export const LINE_ATTEMPTS = 3;

/**
 * Checks a page and lets the model correct it: the whole page for findings that need it, then single lines for
 * findings that name wrong texts. Returns the best version and logs what is still wrong. `max_redos: 0` turns
 * both off.
 */
export async function checkAndCorrect<T extends { text: string }>(options: {
  root: string;
  collection?: string;
  path: string;
  page: T;
  /** Asks the model for a corrected version of the whole page. */
  redo: (instruction: string, current: T) => Promise<T>;
  /** Text the page was made from, to find the right terms for a line. */
  sources: string;
  /** Applies the text with corrected lines to the page. */
  withText: (page: T, text: string) => T;
  maxRedos?: number;
}): Promise<{ page: T; result: CheckResult }> {
  const { root, collection } = options;
  const maxRedos = options.maxRedos ?? loadMaxRedos(root);
  let { page, result } = await checkAndRedo({ ...options, maxRedos });
  const check = await loadCheck(root, collection).catch(() => null);
  if (!check) return { page, result };
  const run = (text: string) => runCheck(check, { path: options.path, collection, text });

  // Do not keep a page that was written again for nothing
  if (page.text !== options.page.text) {
    const before = await run(options.page.text);
    if (countProblems(page.text, result.findings) >= countProblems(options.page.text, before)) {
      page = options.page;
      result = { ...result, findings: before };
    }
  }

  let left: string[] = [];
  if (maxRedos > 0 && redoTexts(result.findings).length > 0) {
    const lines = await fixLines({
      label: options.path,
      text: page.text,
      findings: result.findings,
      sources: options.sources,
      check: run,
      attempts: LINE_ATTEMPTS,
      strayWords: strayWordsOf(root),
    });
    if (lines.text !== page.text) page = options.withText(page, lines.text);
    result = { findings: lines.findings, redos: result.redos + lines.calls };
    left = lines.left;
  }
  logFindings(options.path, result.findings);
  if (left.length > 0) log.warn(`${options.path}: not corrected: ${left.join('; ')}`);
  return { page, result };
}
