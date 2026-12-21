import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import {
  cardSchema,
  collectEntityNames,
  emitEntityEvent,
  ensureValidFrontmatter,
  emitSummaryEvent,
  filterCompanionFiles,
  loadCollectionSchemaTemplates,
  loadSummaryPromptTemplate,
  recoverFrontmatter,
  splitModelPage,
  synthesizeSummary,
} from '../core/compiler-engine.js';
import { emitEvent, RunHandle, withRun } from '../core/hooks.js';
import { CheckResult, countProblems, loadCheck, loadMaxRedos, RejectedAnswerError, runCheck } from '../core/checks.js';
import { checkAndCorrect } from '../core/line-fix.js';
import { loadArchivedAsset } from '../core/asset-extractor.js';
import {
  LINT_CATEGORIES,
  LintCategory,
  LintIssue,
  isFixable,
  lintVault,
  loadPageSchema,
  normalizePath,
} from '../core/lint.js';
import { agentActor, finalizeEntityCard, okfTimestamp, readSources, splitFrontmatter, toBundlePath, withoutFrontmatterFields } from '../core/okf.js';
import { checkLinks, loadBundleFiles } from '../core/links.js';
import { checkSources, summaryAssets } from '../core/sources.js';
import { addPendingEntities, loadPendingEntities, pendingEntitiesPath, pendingKey, retryPendingEntities } from '../core/pending-entities.js';
import { CompilerStats, SummaryFrontmatter } from '../core/types.js';
import { parseYamlMapping, repairYamlLocally } from '../core/yaml-repair.js';
import { asyncPool } from '../utils/async-pool.js';
import { loadIngestionSettings } from '../utils/config.js';
import { cleanMarkdownResponse, fromSafeFilename, parseFrontmatterFromString, toSafeFilename } from '../utils/fs-utils.js';
import {
  clearEngineWrites,
  createGitCommitQueue,
  enableGitCommits,
  gitCommitTracked,
  gitCreateBranch,
  gitCreatePR,
  gitGetCurrentBranch,
  gitKeepProgress,
  gitListModifiedMarkdown,
  trackEngineWrite,
} from '../utils/git.js';
import { logger } from '../utils/logger.js';
import { callAgenticModel, isNonRecoverableError, preflightModelCheck } from '../utils/openai-api.js';
import { throwIfStopped, withStopSignals } from '../utils/run-stop.js';
import { overviewsWiki } from './overviews.js';

const log = logger.withTag('lint');

/** How often the model is asked at least to correct a whole page. */
const FIX_ATTEMPTS = 3;

export interface LintOptions {
  /** Categories, page paths or `all`. Unset: only report. */
  fix?: string[];
  pr?: boolean;
  verbose?: boolean;
}

/**
 * Reports broken, incomplete and missing pages and optionally fixes the selected ones.
 * Returns the number of errors left.
 */
export async function lintWiki(wikiPath: string, options: LintOptions = {}): Promise<number> {
  const root = path.resolve(wikiPath);
  if (!fs.existsSync(path.join(root, 'wiki'))) throw new Error(`No wiki folder found in ${root}`);
  const { fix } = options;

  if (!fix) {
    const issues = await lintVault(root);
    printIssues(issues);
    return countErrors(issues);
  }

  const matches = createSelector(root, fix);
  const selected = (issue: LintIssue) => isFixable(issue) && matches(issue);
  return withRun(root, 'lint', { fix, pr: options.pr !== false, verbose: !!options.verbose }, (run) =>
    withStopSignals(() => runFix(root, run, selected, matches, options))
  );
}

const countErrors = (issues: LintIssue[]) => issues.filter((i) => i.severity === 'error').length;

function printIssues(all: LintIssue[]): void {
  const issues = all.filter((i) => i.severity !== 'hint');
  const waiting = all.length - issues.length;
  for (const [category, title] of Object.entries(LINT_CATEGORIES)) {
    const found = issues.filter((i) => i.category === category).sort((a, b) => a.severity.localeCompare(b.severity));
    if (found.length === 0) continue;
    console.log(`\n${title} [${category}]: ${found.length}`);
    for (const issue of found) console.log(`  ${issue.severity.padEnd(7)}  ${issue.path}\n           ${issue.message}`);
  }
  const errors = countErrors(issues);
  console.log(
    issues.length === 0 ? 'No problems found.' : `\n${errors} error(s), ${issues.length - errors} warning(s).`
  );
  if (issues.some(isFixable)) console.log('Fix them with `mm lint [wiki-path] --fix all`, or name categories or page paths instead of `all`.');
  if (waiting > 0) {
    console.log(`Hint: ${waiting} entity card(s) are waiting to be compiled. The next \`mm sync\` does that, also with an empty inbox.`);
  }
}

/**
 * After a fix only the problems named by the targets are listed, and only their errors count; the rest of
 * the vault is counted in one line.
 */
function report(all: LintIssue[], matches: (issue: LintIssue) => boolean, ...after: (() => void)[]): number {
  const named = all.filter((i) => i.severity !== 'hint' && matches(i));
  if (named.length > 0) printIssues(named);
  const others = all.filter((i) => i.severity !== 'hint' && !matches(i));
  if (others.length > 0) {
    const errors = countErrors(others);
    console.log(`\nOther problems in the wiki: ${errors} error(s), ${others.length - errors} warning(s). Run \`mm lint\` to list them.`);
  }
  for (const step of after) step();
  return countErrors(named);
}

/**
 * Turns the --fix targets into a filter. `all` leaves out the cards the next sync compiles anyway. Throws on a target that is neither a category nor a file.
 */
export function createSelector(root: string, targets: string[]): (issue: LintIssue) => boolean {
  const categories = new Set<string>();
  const paths = new Set<string>();
  let all = false;
  for (const target of targets) {
    const name = target.toLowerCase();
    if (name === 'all') {
      all = true;
    } else if (name in LINT_CATEGORIES) {
      categories.add(name);
    } else {
      const queued = new Set(
        loadPendingEntities(root).map((e) => normalizePath(`wiki/collections/${e.collection}/${toSafeFilename(e.name)}`))
      );
      const match = [path.resolve(root, target), path.resolve(target)]
        .map((full) => ({ full, rel: normalizePath(path.relative(root, full)) }))
        .find(({ full, rel }) => rel.startsWith('wiki/') && (queued.has(rel) || (fs.existsSync(full) && fs.statSync(full).isFile())));
      if (!match) {
        throw new Error(
          `Unknown --fix target '${target}'. Use all, ${Object.keys(LINT_CATEGORIES).join(', ')} or the path of a page. ` +
            'A wiki path goes before --fix: mm lint ./my-wiki --fix yaml'
        );
      }
      paths.add(match.rel);
    }
  }
  return (issue) => (all && issue.severity !== 'hint') || categories.has(issue.category) || paths.has(normalizePath(issue.path));
}

async function runFix(
  root: string,
  run: RunHandle,
  selected: (issue: LintIssue) => boolean,
  /** Problems named by the targets, also those --fix cannot repair. Listed and counted at the end. */
  matches: (issue: LintIssue) => boolean,
  options: LintOptions
): Promise<number> {
  const before = await lintVault(root);
  if (!before.some(selected)) {
    return report(before, matches, () => log.info('Nothing to fix for this selection.'), () => run.skip('nothing_to_fix'));
  }

  const pr = options.pr !== false;
  // Committing a page with manual edits would hide them from `mm overrides`
  let edited = new Set<string>();
  try {
    edited = new Set(gitListModifiedMarkdown(root, 'wiki').map(normalizePath));
  } catch {
    // Not a git repository
  }
  const skipEdited = (issue: LintIssue) => {
    if (!edited.has(normalizePath(issue.path)) || !(pr || ['cutoff', 'checks'].includes(issue.category))) return false;
    log.warn(`Skipping ${issue.path}: it has uncommitted changes. Commit them or run \`mm overrides\` first.`);
    return true;
  };

  enableGitCommits(pr);
  clearEngineWrites();
  const initialBranch = gitGetCurrentBranch(root);
  let branchName = '';
  if (pr) {
    branchName = `lint-${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').split('.')[0]}`;
    gitCreateBranch(root, branchName);
  }
  const { queuedGitCommit, awaitGitCommits } = createGitCommitQueue();

  try {
    const skipped = new Set(before.filter(selected).filter(skipEdited).map((i) => i.path));
    const changed = await fixIssues(root, run, (i) => selected(i) && !skipped.has(i.path), queuedGitCommit, options);
    await awaitGitCommits();

    if (changed) {
      run.setStage('overviews');
      await overviewsWiki(root, undefined, { verbose: options.verbose });
      enableGitCommits(pr);
    }
    const after = await lintVault(root);
    const count = (issues: LintIssue[]) => issues.filter(selected).length;
    run.setResult({ problems_before: count(before), problems_after: count(after), errors: countErrors(after) });

    run.setStage('git');
    if (pr) {
      gitCommitTracked(root, ['wiki/assets'], 'Lint: updated overviews and indexes');
      // Removes the branch again if nothing was committed
      if (gitKeepProgress(root, initialBranch, branchName)) gitCreatePR(root, branchName);
    }
    return report(after, matches, () => log.info(`Lint fix complete: ${count(before)} selected problem(s) before, ${count(after)} left.`));
  } catch (err) {
    await awaitGitCommits();
    if (pr) {
      enableGitCommits(true);
      gitCommitTracked(root, ['wiki/assets'], 'Lint: saved progress of an unfinished run');
      gitKeepProgress(root, initialBranch, branchName);
    }
    log.info('Lint fix did not finish. Fixed pages are kept. Run it again to continue.');
    throw err;
  }
}

/**
 * Fixes the selected problems, the ones that need no model first. Returns whether any page changed.
 */
async function fixIssues(
  root: string,
  run: RunHandle,
  selected: (issue: LintIssue) => boolean,
  queuedGitCommit: (filePath: string, message: string) => Promise<void>,
  options: LintOptions
): Promise<boolean> {
  let changed = false;
  /** Pages written in this run. They are checked again, whatever the targets are. */
  const touched = new Set<string>();
  const pageKey = (page: string) => normalizePath(page).toLowerCase();
  const cardPath = (collection: string, name: string) => `wiki/collections/${collection}/${toSafeFilename(name)}`;
  const collectionOf = (page: string) => page.match(/^wiki\/collections\/([^/]+)\//)?.[1];
  const write = async (page: string, content: string, message: string) => {
    const full = path.join(root, page);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
    trackEngineWrite(full);
    changed = true;
    touched.add(pageKey(page));
    await queuedGitCommit(full, message);
  };

  // Names referenced by a repaired summary whose card does not know the summary yet
  const { summaryPrompt, activeSchemas } = loadSummaryPromptTemplate(root);
  const schemaTemplates = loadCollectionSchemaTemplates(root, activeSchemas);
  const toCompile = new Set<string>();
  const queueCards = (cards: { collection: string; name: string; summaries: string[] }[], reason: string) => {
    for (const card of cards) {
      toCompile.add(pendingKey(card.collection, card.name));
      touched.add(pageKey(cardPath(card.collection, card.name)));
    }
    // Saved right away, so nothing is lost if the run stops
    addPendingEntities(
      root,
      cards.map((c) => ({
        schemaName: c.collection,
        entityName: c.name,
        summaryPaths: c.summaries.map((s) => path.join(root, s)),
        error: reason,
      }))
    );
    if (cards.length > 0) trackEngineWrite(pendingEntitiesPath(root));
  };
  const summaryFixed = (page: string, existed: boolean, startedAt: number, usedModel: boolean, checks?: CheckResult) => {
    const frontmatter = parseFrontmatterFromString(fs.readFileSync(path.join(root, page), 'utf8')) as SummaryFrontmatter;
    const resource = normalizePath(toBundlePath(page));
    const cards = Object.entries(collectEntityNames(frontmatter, activeSchemas, schemaTemplates)).flatMap(([collection, names]) =>
      names
        .filter((name) => {
          const card = path.join(root, 'wiki', 'collections', collection, toSafeFilename(name));
          return !fs.existsSync(card) || !readSources(fs.readFileSync(card, 'utf8')).some((s) => normalizePath(s.resource) === resource);
        })
        .map((name) => ({ collection, name, summaries: [page] }))
    );
    queueCards(cards, 'Not compiled yet: its summary was fixed by mm lint');
    summaryWritten(page, frontmatter, existed, startedAt, usedModel, checks);
  };
  const summaryWritten = (page: string, frontmatter: SummaryFrontmatter, existed: boolean, startedAt: number, usedModel: boolean, checks?: CheckResult) =>
    emitSummaryEvent({
      summaryPath: path.join(root, page),
      frontmatter,
      existed,
      activeSchemas,
      schemaTemplates,
      frontmatterRepaired: usedModel,
      checks,
      durationMs: Date.now() - startedAt,
    });
  const cardFixed = (page: string, collection: string, content: string, startedAt: number, checks?: CheckResult) =>
    emitEntityEvent({
      schemaName: collection,
      entityName: parseFrontmatterFromString(content).title || fromSafeFilename(page),
      result: { entityPath: path.join(root, page), compiledText: content, created: false, batches: 0, checks },
      sourceSummaries: readSources(content).map((s) => path.join(root, 'wiki', s.resource)),
      durationMs: Date.now() - startedAt,
    });

  /** Puts a page together again. Title, sources and other engine fields never come from the model. */
  const buildPage = (page: string, content: string, fm: Record<string, any>, body: string, keep: { title?: string; status?: string }) => {
    const collection = collectionOf(page);
    const matchesFile = typeof fm.title === 'string' && normalizePath(toSafeFilename(fm.title)) === normalizePath(path.basename(page));
    const title = keep.title || (matchesFile ? fm.title : fromSafeFilename(page));
    const sources = readSources(content);
    const assets = summaryAssets(content);
    const { sources: _sources, assets: _assets, ...rest } = fm;
    if (collection) {
      const text = `---\n${YAML.stringify({ ...rest, title })}---\n${body}`;
      return finalizeEntityCard(text, { entityName: title, schemaName: collection, sources });
    }
    const result = {
      ...rest,
      type: 'Summary',
      title,
      generated: { by: agentActor(), at: okfTimestamp() },
      status: keep.status ?? 'stable',
      ...(sources.length > 0 ? { sources } : {}),
      ...(assets.length > 0 ? { assets } : {}),
    };
    return `---\n${YAML.stringify(result)}---\n${body}`;
  };
  /** Schema or prompt that describes the frontmatter of a page. */
  const instructionsFor = (page: string): string | undefined => {
    const collection = collectionOf(page);
    if (!collection) return summaryPrompt;
    const template = schemaTemplates[collection];
    return template ? cardSchema(template, fromSafeFilename(page), okfTimestamp()) : undefined;
  };

  /** Repairs sources and links in code. Runs last, because other fixes can add pages and links. */
  const fixReferences = async () => {
    const issues = (await lintVault(root)).filter((i) => isReference(i) && selected(i));
    const files = loadBundleFiles(path.join(root, 'wiki'));
    for (const page of new Set(issues.map((i) => i.path))) {
      const startedAt = Date.now();
      const rel = page.slice('wiki/'.length);
      const has = (category: LintCategory) => issues.some((i) => i.path === page && i.category === category);
      let content = fs.readFileSync(path.join(root, page), 'utf8');
      if (has('sources')) content = checkSources(content, rel, files)?.text ?? content;
      if (has('links')) {
        const { frontmatterBlock, body } = splitFrontmatter(content);
        content = frontmatterBlock + checkLinks(body, rel, files).text;
      }
      await write(page, content, `Repaired links: ${path.basename(page)}`);
      log.info(`Repaired links of ${page} without a model.`);
      const collection = collectionOf(page);
      if (collection) cardFixed(page, collection, content, startedAt);
      else summaryWritten(page, parseFrontmatterFromString(content), true, startedAt, false);
    }
  };

  // 1. Invalid YAML that can be fixed in code
  for (const issue of (await lintVault(root)).filter((i) => i.category === 'yaml' && selected(i))) {
    const content = fs.readFileSync(path.join(root, issue.path), 'utf8');
    const { yaml, body } = splitFrontmatter(content);
    const repaired = yaml === null ? null : repairYamlLocally(yaml);
    if (!repaired) continue;
    const fixed = `---\n${YAML.stringify(repaired)}---\n${body}`;
    await write(issue.path, fixed, `Repaired frontmatter: ${path.basename(issue.path)}`);
    log.info(`Repaired the frontmatter of ${issue.path} without a model.`);
    const collection = collectionOf(issue.path);
    if (collection) cardFixed(issue.path, collection, fixed, Date.now());
    else summaryFixed(issue.path, true, Date.now(), false);
  }

  const issues = (await lintVault(root)).filter((i) => selected(i) && !isReference(i));
  const byCategory = (...categories: LintCategory[]) => issues.filter((i) => categories.includes(i.category));
  for (const issue of byCategory('queued')) {
    for (const entry of loadPendingEntities(root)) {
      if (issue.path === cardPath(entry.collection, entry.name)) {
        toCompile.add(pendingKey(entry.collection, entry.name));
        touched.add(pageKey(issue.path));
      }
    }
  }
  if (issues.length === 0 && toCompile.size === 0) {
    await fixReferences();
    return changed;
  }

  run.setStage('preflight');
  await preflightModelCheck();
  const settings = loadIngestionSettings(root);

  /** Runs one fix per item; a failed one is reported and does not stop the others. */
  const runAll = async (items: LintIssue[], label: string, fix: (issue: LintIssue) => Promise<void>) => {
    let done = 0;
    await asyncPool(settings.concurrency, items, async (issue) => {
      throwIfStopped();
      try {
        await fix(issue);
        log.info(`[${label} ${++done}/${items.length}] ${issue.path} done`);
      } catch (e: any) {
        if (isNonRecoverableError(e)) throw e;
        log.error(`Could not fix ${issue.path}: ${e.message}`);
        if (!collectionOf(issue.path)) emitEvent('summary.failed', { asset: issue.path, error: e.message });
      }
    });
  };

  // 2. Frontmatter that needs the model; the text of the page is kept
  run.setStage('summaries');
  await runAll(byCategory('yaml', 'metadata'), 'frontmatter', async (issue) => {
    const startedAt = Date.now();
    const full = path.join(root, issue.path);
    const content = fs.readFileSync(full, 'utf8');
    const collection = collectionOf(issue.path);

    let existing: Record<string, any> = {};
    let { yaml, body } = splitModelPage(content);
    if (issue.category === 'metadata') {
      existing = parseYamlMapping(splitFrontmatter(content).yaml!);
      body = splitFrontmatter(content).body;
      yaml = null;
    }
    const { frontmatter } = await recoverFrontmatter(yaml, body, { label: issue.path, instructions: instructionsFor(issue.path) });
    if (fs.readFileSync(full, 'utf8') !== content) throw new Error('The page was changed in the meantime');

    const known = Object.fromEntries(Object.entries(existing).filter(([, value]) => value !== null));
    const fm: Record<string, any> = { ...frontmatter, ...known };
    // The model may leave out lists that have no entries
    const schema = loadPageSchema(root, collection);
    for (const key of new Set([...schema.requiredLists, 'tags'])) fm[key] ??= [];

    const fixed = buildPage(issue.path, content, fm, body, existing);
    await write(issue.path, fixed, `Repaired frontmatter: ${path.basename(issue.path)}`);
    if (collection) cardFixed(issue.path, collection, fixed, startedAt);
    else summaryFixed(issue.path, true, startedAt, true);
  });

  // 3. Summaries that are missing or cut off are written again from the archived file
  const loadOriginal = async (asset: string) => {
    const match = asset.match(/^wiki\/assets\/([^/]+)\/processed\/(.+)$/);
    if (!match || !fs.existsSync(path.join(root, asset))) throw new Error('The archived file does not exist');
    const [, dateFolder, file] = match;
    const processedPath = path.join(root, 'wiki', 'assets', dateFolder, 'processed');
    const { mdFiles } = filterCompanionFiles(fs.readdirSync(processedPath));
    const paths = { processedPath, sourcesPath: path.join(root, 'wiki', 'assets', dateFolder, 'sources'), dateFolder };
    return { ...(await loadArchivedAsset(file, paths, mdFiles, root)), baseName: path.basename(file, path.extname(file)) };
  };
  const summarize = async (asset: string) => {
    const { baseName, ...extracted } = await loadOriginal(asset);
    return synthesizeSummary(extracted.rawText, extracted.companionMetadata, baseName, summaryPrompt, extracted.referencedAssets, root);
  };
  await runAll(byCategory('unsummarized'), 'summaries', async (issue) => {
    const startedAt = Date.now();
    const { frontmatter, fullMarkdown, frontmatterRepaired, checks } = await summarize(issue.path);
    // Another file may have a summary with the same title
    const base = toSafeFilename(String(frontmatter.title)).slice(0, -3);
    let page = `wiki/summaries/${base}.md`;
    for (let n = 2; fs.existsSync(path.join(root, page)); n++) page = `wiki/summaries/${base} (${n}).md`;
    await write(page, fullMarkdown, `Added summary for ${frontmatter.title}`);
    summaryFixed(page, false, startedAt, frontmatterRepaired, checks);
  });

  const overridden = overriddenPages(root);
  const cutOff = byCategory('cutoff').filter((issue) => {
    if (!overridden.has(normalizePath(issue.path))) return true;
    log.warn(`Skipping ${issue.path}: writing it again would drop your manual edits (mm overrides). Please complete it by hand.`);
    return false;
  });
  await runAll(cutOff.filter((i) => !collectionOf(i.path)), 'summaries', async (issue) => {
    const startedAt = Date.now();
    const full = path.join(root, issue.path);
    const content = fs.readFileSync(full, 'utf8');
    const asset = summaryAssets(content).find((a) => a.includes('/processed/'));
    if (!asset) throw new Error('The summary does not name the file it was made from');
    const { frontmatter, bodyContent, frontmatterRepaired, checks } = await summarize(asset);
    if (fs.readFileSync(full, 'utf8') !== content) throw new Error('The page was changed in the meantime');
    // Links use the file name, so the title stays
    const title = parseFrontmatterFromString(content).title || fromSafeFilename(issue.path);
    await write(issue.path, `---\n${YAML.stringify({ ...frontmatter, title })}---\n${bodyContent}`, `Rewrote summary: ${title}`);
    summaryFixed(issue.path, true, startedAt, frontmatterRepaired, checks);
  });

  /** What a page was made from: the archived file of a summary, or the newest `limit` summaries of a card. */
  const loadSources = async (page: string, content: string, limit: number): Promise<string> => {
    if (!collectionOf(page)) {
      const asset = summaryAssets(content).find((a) => a.includes('/processed/'));
      if (!asset) return '';
      const { rawText, companionMetadata } = await loadOriginal(asset);
      return [companionMetadata, rawText].filter(Boolean).join('\n\n');
    }
    return readSources(content)
      .map((s) => path.join(root, 'wiki', s.resource))
      .filter((file) => fs.existsSync(file))
      .slice(-limit)
      .map((file) => `### Source: ${path.basename(file, '.md')}\n\n${withoutFrontmatterFields(fs.readFileSync(file, 'utf8'), ['sources', 'assets', 'generated'])}`)
      .join('\n\n---\n\n');
  };

  // 4. Pages that fail a check are corrected in place, if possible only the wrong lines; summaries first, because cards are compiled from them
  const correct = async (issue: LintIssue) => {
    const startedAt = Date.now();
    const full = path.join(root, issue.path);
    const content = fs.readFileSync(full, 'utf8');
    const collection = collectionOf(issue.path);
    const check = await loadCheck(root, collection);
    if (!check) return;
    const failed = countProblems(content, await runCheck(check, { path: issue.path, collection, text: content }));
    // An earlier step may have fixed it already
    if (failed === 0) return;

    const existing = parseYamlMapping(splitFrontmatter(content).yaml!);
    // Lines only get matching passages, so all sources are searched for them
    const allSources = await loadSources(issue.path, content, Infinity).catch((e: any) => {
      if (isNonRecoverableError(e)) throw e;
      log.warn(`The sources of ${issue.path} cannot be read: ${e.message}`);
      return '';
    });
    if (!allSources) log.warn(`Correcting ${issue.path} without its sources, because none were found.`);
    const words = (text: string) => splitFrontmatter(text).body.split(/\s+/).filter(Boolean).length;
    const { page, result } = await checkAndCorrect({
      root,
      collection,
      path: issue.path,
      page: { text: content },
      maxRedos: Math.max(FIX_ATTEMPTS, loadMaxRedos(root)),
      sources: allSources,
      withText: (_page, text) => ({ text }),
      redo: async (instruction, current) => {
        // Large cards have hundreds of summaries, so use as many as for one compile step
        const sources = collection ? await loadSources(issue.path, content, Math.max(1, settings.maxSummariesPerEntity)) : allSources;
        const answer = cleanMarkdownResponse(await callAgenticModel([
          { role: 'system', content: 'You correct existing wiki pages. Return the complete markdown page with its YAML frontmatter, without code block wraps or explanations.' },
          {
            role: 'user',
            content: [
              ...(sources ? [`## Sources of the page\n\n${sources}`] : []),
              `## Page to correct\n\n${withoutFrontmatterFields(current.text, ['sources', 'assets', 'generated'])}`,
              instruction,
            ].join('\n\n---\n\n'),
          },
        ]));
        const valid = await ensureValidFrontmatter(answer, { label: issue.path, instructions: instructionsFor(issue.path) }).catch((e: any) => {
          throw isNonRecoverableError(e) ? e : new RejectedAnswerError(e.message);
        });
        if (words(valid) < words(content) / 2) throw new RejectedAnswerError('The model returned a much shorter page');
        const { yaml, body } = splitFrontmatter(valid);
        return { text: buildPage(issue.path, content, parseYamlMapping(yaml!), body, existing) };
      },
    });
    if (countProblems(page.text, result.findings) >= failed) throw new Error('It still fails its check, so the page was not changed');
    if (fs.readFileSync(full, 'utf8') !== content) throw new Error('The page was changed in the meantime');
    await write(issue.path, page.text, `Corrected after a failed check: ${path.basename(issue.path)}`);
    if (collection) cardFixed(issue.path, collection, page.text, startedAt, result);
    else summaryFixed(issue.path, true, startedAt, false, result);
  };
  const notOverridden = (issue: LintIssue) => {
    if (!overridden.has(normalizePath(issue.path))) return true;
    log.warn(`Skipping ${issue.path}: correcting it could drop your manual edits (mm overrides). Please correct it by hand.`);
    return false;
  };
  /** Pages that fail now: the selected ones, and those written in this run. */
  const findFailing = async (wanted: (issue: LintIssue) => boolean) => {
    const found = (await lintVault(root)).filter(
      (i) => i.category === 'checks' && isFixable(i) && wanted(i) && (selected(i) || touched.has(pageKey(i.path)))
    );
    // A page can fail several checks, but is corrected in one go
    return [...new Map(found.map((i) => [i.path, i])).values()].filter(notOverridden);
  };
  await runAll(await findFailing((i) => !collectionOf(i.path)), 'checks', correct);

  // 5. Compile cards: cut-off ones from all their summaries, queued ones, and those of repaired summaries
  for (const issue of cutOff) {
    const collection = collectionOf(issue.path);
    if (!collection) continue;
    const content = fs.readFileSync(path.join(root, issue.path), 'utf8');
    const summaries = readSources(content).map((s) => `wiki${s.resource}`).filter((s) => fs.existsSync(path.join(root, s)));
    if (summaries.length === 0 || !schemaTemplates[collection]) {
      log.error(`Could not fix ${issue.path}: ${summaries.length === 0 ? 'none of its summaries exist' : 'its collection is not installed'}.`);
      continue;
    }
    queueCards([{ collection, name: fromCardPath(content, issue.path), summaries }], cutOffError(issue));
  }
  if (toCompile.size > 0) {
    run.setStage('entities');
    const zero = () => Object.fromEntries(activeSchemas.map((s) => [s, 0]));
    const stats: CompilerStats = {
      summariesSuccess: 0, summariesFailed: 0, entitiesSuccess: zero(), entitiesFailed: zero(),
      overviewsSuccess: 0, overviewsFailed: 0, indexesSuccess: 0, indexesFailed: 0,
    };
    await retryPendingEntities({
      absoluteWikiRoot: root,
      schemaTemplates,
      concurrency: settings.concurrency,
      maxSummariesPerBatch: settings.maxSummariesPerEntity,
      maxEntityWords: settings.maxEntityWords,
      minCondensedShare: settings.minCondensedShare,
      stats,
      queuedGitCommit,
      only: toCompile,
    });
    if (Object.values(stats.entitiesSuccess).some((n) => n > 0)) changed = true;
  }
  // Cards that are still queued were not written
  for (const entry of loadPendingEntities(root)) touched.delete(pageKey(cardPath(entry.collection, entry.name)));
  // Checked only now, because compiling can correct a card or damage it
  await runAll(await findFailing((i) => !!collectionOf(i.path)), 'checks', correct);
  await fixReferences();
  return changed;
}

/** Problems that are always fixed in code. */
const isReference = (issue: LintIssue) => issue.category === 'sources' || issue.category === 'links';

const cutOffError = (issue: LintIssue) => `Not compiled yet: ${issue.message}`;

/** Name to compile a card under. The title is only used if it leads to the same file. */
function fromCardPath(content: string, page: string): string {
  const title = parseFrontmatterFromString(content).title;
  return typeof title === 'string' && normalizePath(toSafeFilename(title)) === normalizePath(path.basename(page))
    ? title
    : fromSafeFilename(page);
}

/** Pages with manual edits saved by `mm overrides`. */
function overriddenPages(root: string): Set<string> {
  const dir = path.join(root, 'wiki', 'assets', 'overrides');
  const pages = new Set<string>();
  if (!fs.existsSync(dir)) return pages;
  for (const entry of fs.readdirSync(dir)) {
    try {
      for (const { file } of JSON.parse(fs.readFileSync(path.join(dir, entry, 'overrides.json'), 'utf8'))) {
        pages.add(normalizePath(file));
      }
    } catch {
      // Not a snapshot, or unreadable
    }
  }
  return pages;
}
