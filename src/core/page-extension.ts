/**
 * Adds many sources to a page without writing the page again: the model extracts short statements from the
 * sources, the engine adds them to the sections, and only a page above the word target is condensed.
 */
import { asyncPool, createLimiter } from '../utils/async-pool.js';
import { countWords, splitFrontmatter } from './okf.js';

/** How often sources without a usable statement are sent again. */
const EXTRACT_ATTEMPTS = 3;
const MAX_STATEMENTS = 3;
const MIN_STATEMENT_WORDS = 5;
const MAX_STATEMENT_WORDS = 120;
/** Words of the page shown to the model as an example of its language and style. */
const EXAMPLE_WORDS = 200;

/** Part of the word target a page is condensed to, so that it is not condensed again after every new source. */
const CONDENSE_TO = 0.85;
/** Shorter sections are not condensed. */
const MIN_SECTION_WORDS = 300;
/** Longer sections are condensed in pieces, because models cut long texts down to a stub. */
const PIECE_WORDS = 1_200;
/** Beginning of each point shown to the model to sort the points by topic. */
const TOPIC_WORDS = 30;
const GROUP_ATTEMPTS = 2;
/** Share of the points that must have a topic. The others stay in order behind the topics. */
const MIN_GROUPED_SHARE = 0.8;
const CONDENSE_PASSES = 3;
const CONDENSE_ATTEMPTS = 3;
/** A longer answer, relative to the expected words, is only used if no other attempt is better. */
const MAX_CONDENSED_SHARE = 1.4;
/** How much longer than its target a section may stay. */
const TOLERANCE = 1.25;

export interface PageSource {
  title: string;
  content: string;
}

export interface ExtendOptions {
  /** Name of the page. */
  subject: string;
  /** Sources sent with one request. */
  batchSize: number;
  /** Requests running at the same time, across all pages. */
  concurrency: number;
  /** 0: no target. */
  maxWords: number;
  /** A condensed piece with less than this share of the requested words has lost content. */
  minCondensedShare: number;
  ask: (prompt: string) => Promise<string>;
  /** Errors that end the run are thrown, others only concern some sources. */
  isFatal: (e: unknown) => boolean;
  /** Called after the statements of some sources (indexes) were added. */
  onAdded: (page: string, added: number[]) => void;
  /** Short progress messages. */
  log: Record<'info' | 'warn' | 'debug', (message: string) => void>;
}

interface Section {
  heading: string;
  lines: string[];
}

interface Statement {
  section: string;
  text: string;
}

const inSlot = createLimiter();
const normalized = (heading: string) => heading.replace(/[#*_\s]+/g, ' ').trim().toLowerCase();
const title = (heading: string) => `"${heading.replace(/^#+\s*/, '')}"`;
const wordsOf = (lines: string[]) => countWords(lines.join('\n'));

/**
 * Numbers that identify something, such as years and case numbers, the latter with their court or register
 * (`VI ZR 12/20`). Days and months are left out, because dates may be written differently.
 */
const identifiers = (text: string) =>
  text.replace(/%[\dA-F]{2}/gi, ' ').match(/(?:\b[A-Z]\w*\s+[A-Z]\w*\s+)?\d+\/\d+|\d{3,}/g)?.map((n) => n.replace(/\s+/g, ' ')) ?? [];

/** Numbers of a text that its original does not have, so the model made them up or copied them wrong. */
export function inventedNumbers(text: string, original: string): string[] {
  const known = new Set(identifiers(original));
  const numbers = new Set([...known].flatMap((n) => [n.split(' ').pop()!, ...n.split(' ').pop()!.split('/')]));
  return [...new Set(identifiers(text))].filter((n) => {
    const number = n.split(' ').pop()!;
    // Lists such as `VI ZR 12/20, 14/20` name the register only once
    return !(known.has(n) || known.has(number) || (n === number && numbers.has(n)));
  });
}

/** Splits text at its `## ` headings. The first part has no heading. */
function splitSections(text: string): Section[] {
  const result: Section[] = [{ heading: '', lines: [] }];
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (!fenced && /^## /.test(line)) result.push({ heading: line.trim(), lines: [] });
    else result[result.length - 1].lines.push(line);
  }
  return result;
}

function joinSections(page: string, parts: Section[]): string {
  const { body } = splitFrontmatter(page);
  const text = parts.map((s) => [...(s.heading ? [s.heading] : []), ...s.lines].join('\n')).join('\n');
  return page.slice(0, page.length - body.length) + text;
}

function extractPrompt(page: string, subject: string, sources: PageSource[]): string {
  const { body } = splitFrontmatter(page);
  const headings = splitSections(body).slice(1).map((s) => s.heading.replace(/^#+\s*/, ''));
  const example = body.split(/(?<=\s)/).slice(0, EXAMPLE_WORDS).join('').trim();
  return `Extract what each source below says about "${subject}", for the wiki page with this name.

- Write one or two statements for every source: what it decides, states or adds about "${subject}". If a source only confirms what is generally known, say what it confirms.
- Each statement is one complete sentence of at most 40 words that can be understood without the source. End it with the citation of the source in parentheses, such as author or court, date and number.
- Use only what the source says. Copy names, dates and numbers exactly.
- Write in the language and style of the page.
- Output one line per statement and nothing else, in this format:
number of the source | section | statement
${headings.length > 0 ? `- The section is the best match of: ${headings.join('; ')}` : '- Write "-" as section.'}

# Beginning of the page, only as an example of its language and style

${example}

# Sources

${sources.map((s, i) => `### Source ${i + 1}: ${s.title}\n\n${s.content}`).join('\n\n---\n\n')}`;
}

/** Reads `number | section | statement` lines. Sources without a usable line get an empty list. */
function parseStatements(answer: string, count: number): Statement[][] {
  const result: Statement[][] = Array.from({ length: count }, () => []);
  for (const line of answer.split(/\r?\n/)) {
    const match = /^[\s|*-]*(?:source\s*)?(\d+)\W*?\|([^|]*)\|(.+)$/i.exec(line);
    const statements = match && result[Number(match[1]) - 1];
    if (!statements || statements.length >= MAX_STATEMENTS) continue;
    const text = match[3].replace(/\|\s*$/, '').trim().replace(/^[-*]\s+/, '');
    const words = countWords(text);
    if (words >= MIN_STATEMENT_WORDS && words <= MAX_STATEMENT_WORDS) statements.push({ section: match[2], text });
  }
  return result;
}

/** Adds statements as list items to the end of their sections; those of unknown sections go to the last one. */
function insertStatements(page: string, statements: Statement[]): string {
  const parts = splitSections(splitFrontmatter(page).body);
  const known = new Set(parts.flatMap((s) => s.lines.map((l) => l.trim())));
  for (const { section, text } of statements) {
    const item = `- ${text}`;
    if (known.has(item)) continue;
    known.add(item);
    const target = parts.find((s) => s.heading && normalized(s.heading) === normalized(section)) ?? parts[parts.length - 1];
    const end = target.lines.join('\n').trimEnd();
    const lastLine = end.slice(end.lastIndexOf('\n') + 1);
    target.lines = [...`${end}${!end || /^- /.test(lastLine) ? '\n' : '\n\n'}${item}`.split('\n'), ''];
  }
  return joinSections(page, parts);
}

function condensePrompt(heading: string, text: string, words: number, limit: number): string {
  return `Condense a part of the section "${heading.replace(/^#+\s*/, '')}" of a wiki page. It has about ${words} words and is too long. Write a version with about ${limit} words, so about ${Math.round((1 - limit / words) * 100)}% has to go.

- Merge points on the same subject into one and remove repetition first. Then drop individual details.
- Keep rules, conditions, exceptions, and points where sources differ or changed.
- If several sources say the same, cite only the most important or most recent ones. The page lists all sources elsewhere.
- Write numbered points as a numbered list again, with one point per subject and its bold title. Work loose list items into the point on their subject.
- Copy names, dates, numbers and link targets exactly, and do not add anything. Keep the language, the style and the order of subjects.
- Output only the condensed text, without the section heading, explanation or code fences.

${text}`;
}

/** Splits lines at their top-level list items. The first part is the text before the first item. */
function splitPoints(lines: string[]): string[][] {
  const points: string[][] = [[]];
  for (const line of lines) {
    if (/^([-*+]|\d+[.)])\s/.test(line)) points.push([]);
    points[points.length - 1].push(line);
  }
  return points;
}

function groupPrompt(heading: string, points: string[][]): string {
  const start = (point: string[]) =>
    point.join(' ').replace(/\]\([^)\s]*\)/g, ']').replace(/^\S+\s+/, '').split(/\s+/).slice(0, TOPIC_WORDS).join(' ');
  return `Sort the points of the section "${heading.replace(/^#+\s*/, '')}" of a wiki page by topic, so that points on the same subject can be merged. Only the beginning of each point is shown.

- Points that say something similar belong to the same topic. Go by what they say, not by their titles.
- Use specific topics with at most 15 points. Split a larger topic by the question its points answer.
- Assign every number to exactly one topic.
- Output one line per topic and nothing else, in this format:
topic: 1, 4, 7

${points.map((p, i) => `${i + 1}. ${start(p)}`).join('\n')}`;
}

/** Reads `topic: 1, 4, 7` lines and returns the indexes per topic, or undefined if too many points have none. */
function parseGroups(answer: string, count: number): number[][] | undefined {
  const open = new Set(Array.from({ length: count }, (_, i) => i));
  const groups: number[][] = [];
  for (const line of answer.split(/\r?\n/)) {
    const match = /:[\s*]*(\d+(?:\s*,\s*\d+)*)[\s.,]*$/.exec(line);
    const group = (match?.[1].split(',') ?? []).map((n) => Number(n) - 1).filter((i) => open.delete(i));
    if (group.length > 0) groups.push(group.sort((a, b) => a - b));
  }
  if (groups.length < 2 || open.size > count * (1 - MIN_GROUPED_SHARE)) return undefined;
  groups.sort((a, b) => a[0] - b[0]);
  return open.size > 0 ? [...groups, [...open]] : groups;
}

/**
 * Splits lines into pieces of about PIECE_WORDS words, never before an indented line. A group of lines only
 * continues a piece that is at least half full if it fits.
 */
function splitPieces(groups: string[][]): string[][] {
  const pieces: string[][] = [[]];
  let words = 0;
  for (const group of groups) {
    let startNew = words >= PIECE_WORDS / 2 && words + wordsOf(group) > PIECE_WORDS * TOLERANCE;
    for (const line of group) {
      if ((startNew || words >= PIECE_WORDS) && /^\S/.test(line)) {
        pieces.push([]);
        words = 0;
        startNew = false;
      }
      pieces[pieces.length - 1].push(line);
      words += countWords(line);
    }
  }
  if (pieces.length > 1 && words < MIN_SECTION_WORDS) {
    const last = pieces.pop()!;
    pieces[pieces.length - 1].push(...last);
  }
  return pieces;
}

/** Numbers the top-level items of numbered lists in order, since every piece starts again at 1. */
function renumber(lines: string[]): string[] {
  let n = 0;
  return lines.map((line) => {
    if (/^#/.test(line)) n = 0;
    return line.replace(/^\d+([.)]\s)/, (_, rest) => `${++n}${rest}`);
  });
}

async function condensePage(page: string, options: ExtendOptions): Promise<string> {
  const parts = splitSections(splitFrontmatter(page).body);
  const long = parts.filter((s) => wordsOf(s.lines) >= MIN_SECTION_WORDS);
  const longWords = long.reduce((sum, s) => sum + wordsOf(s.lines), 0);
  const shortWords = countWords(splitFrontmatter(page).body) - longWords;
  const share = Math.max(0.1, (options.maxWords * CONDENSE_TO - shortWords) / longWords);
  if (share >= 1) return page;

  const condensePiece = async (heading: string, lines: string[], ratio: number, name: string): Promise<string[]> => {
    const text = lines.join('\n').trim();
    const words = countWords(text);
    const limit = Math.floor(words * ratio);
    let best = lines;
    let bestWords = words;
    for (let attempt = 0; attempt < CONDENSE_ATTEMPTS; attempt++) {
      try {
        const answer = await inSlot(options.concurrency, () => options.ask(condensePrompt(heading, text, words, limit)));
        const result = splitSections(answer);
        // Only the heading of the section itself may be repeated
        if (result.length > 2 || (result.length === 2 && normalized(result[1].heading) !== normalized(heading))) continue;
        const condensed = result[result.length - 1].lines.join('\n').trim();
        const got = countWords(condensed);
        if (got < limit * options.minCondensedShare || got >= bestWords) {
          options.log.debug(`${name}: rejected an answer with ${got} words, asked for ${limit}`);
          continue;
        }
        const invented = inventedNumbers(condensed, text);
        if (invented.length > 0) {
          options.log.debug(`${name}: rejected an answer with numbers that are not in the page: ${invented.join(', ')}`);
          continue;
        }
        best = ['', ...condensed.split('\n'), ''];
        bestWords = got;
        if (got <= limit * MAX_CONDENSED_SHARE) break;
      } catch (e) {
        if (options.isFatal(e)) throw e;
      }
    }
    options.log.info(best === lines ? `${name} could not be condensed, keeping ${words} words` : `${name} condensed (${words} -> ${bestWords} words)`);
    return best;
  };

  /** Puts points on the same topic next to each other, because every piece is condensed on its own. */
  const groupByTopic = async ({ heading, lines }: Section): Promise<string[][]> => {
    const [intro, ...points] = splitPoints(lines);
    // The order matters below subheadings
    if (points.length < 3 || lines.some((l) => /^#/.test(l))) return [lines];
    for (let attempt = 0; attempt < GROUP_ATTEMPTS; attempt++) {
      try {
        const answer = await inSlot(options.concurrency, () => options.ask(groupPrompt(heading, points)));
        const groups = parseGroups(answer, points.length);
        if (!groups) continue;
        options.log.info(`${title(heading)}: sorted ${points.length} points into ${groups.length} topics`);
        return [intro, ...groups.map((group) => group.flatMap((i) => points[i]))];
      } catch (e) {
        if (options.isFatal(e)) throw e;
      }
    }
    options.log.info(`${title(heading)}: could not sort the points by topic, keeping their order`);
    return [lines];
  };

  await asyncPool(long.length, long, async (section) => {
    const target = wordsOf(section.lines) * share;
    for (let pass = 0; pass < CONDENSE_PASSES; pass++) {
      const words = wordsOf(section.lines);
      if (words <= target * TOLERANCE) break;
      // At most half per pass, so that the next one can still merge points from different pieces
      const ratio = Math.max(0.5, target / words);
      let pieces = splitPieces([section.lines]);
      if (pass === 0 && pieces.length > 1) pieces = splitPieces(await groupByTopic(section));
      const condensed = await asyncPool(pieces.length, pieces, (lines, i) =>
        condensePiece(section.heading, lines, ratio, `${title(section.heading)} round ${pass + 1}, piece ${i + 1}/${pieces.length}`)
      );
      section.lines = renumber(condensed.flat().join('\n').replace(/\n{3,}/g, '\n\n').split('\n'));
      if (wordsOf(section.lines) === words) break;
    }
    const words = wordsOf(section.lines);
    if (words > target * TOLERANCE) {
      options.log.warn(`${title(section.heading)} could only be condensed to ${words} of ${Math.round(target)} words`);
    }
  });
  return joinSections(page, parts);
}

/**
 * Adds the statements of all sources to a page and condenses it if it is longer than `maxWords` then. Returns
 * the indexes of the sources without a usable statement, with the reason.
 */
export async function extendPage(
  page: string,
  sources: PageSource[],
  options: ExtendOptions
): Promise<{ page: string; missing: number[]; reason: string }> {
  const batches: number[][] = [];
  for (let i = 0; i < sources.length; i += options.batchSize) {
    batches.push(sources.slice(i, i + options.batchSize).map((_, n) => i + n));
  }
  const original = page;
  const missing: number[] = [];
  let reason = '';
  let done = 0;
  if (batches.length > 1) {
    options.log.info(`adding ${sources.length} sources in ${batches.length} parts, up to ${options.concurrency} at a time...`);
  }
  await asyncPool(options.concurrency, batches, async (batch) => {
    let open = batch;
    await inSlot(options.concurrency, async () => {
      const added: number[] = [];
      const statements: Statement[] = [];
      for (let attempt = 0; attempt < EXTRACT_ATTEMPTS && open.length > 0; attempt++) {
        try {
          const found = parseStatements(await options.ask(extractPrompt(original, options.subject, open.map((i) => sources[i]))), open.length);
          statements.push(...found.flat());
          added.push(...open.filter((_, n) => found[n].length > 0));
          open = open.filter((_, n) => found[n].length === 0);
        } catch (e: any) {
          if (options.isFatal(e)) throw e;
          // The request itself was already repeated
          reason = e.message;
          break;
        }
      }
      done++;
      if (added.length > 0) {
        page = insertStatements(page, statements);
        options.onAdded(page, added);
      }
      const total = countWords(splitFrontmatter(page).body);
      const skipped = open.length > 0 ? `, ${open.length} without a usable answer` : '';
      options.log.info(`part ${done}/${batches.length}: added ${added.length} source(s)${skipped} (page: ${total} words)`);
    });
    missing.push(...open);
  });
  if (missing.length > 0) reason ||= `The model gave no statements for ${missing.length} source(s)`;

  const words = countWords(splitFrontmatter(page).body);
  if (page !== original && options.maxWords > 0 && words > options.maxWords) {
    options.log.info(`all sources added, condensing the page from ${words} to less than ${options.maxWords} words...`);
    page = await condensePage(page, options);
    options.log.info(`condensed the page to ${countWords(splitFrontmatter(page).body)} words`);
  }
  return { page, missing, reason };
}
