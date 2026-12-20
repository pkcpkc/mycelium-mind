import * as fs from 'fs';
import * as path from 'path';
import {
  toSafeFilename,
  cleanMarkdownResponse,
  parseFrontmatterFromString
} from '../utils/fs-utils.js';
import { gitCreatePR, gitCreateBranch, gitCommitAll, enableGitCommits, createGitCommitQueue, gitGetCurrentBranch, gitDiscardBranch, gitKeepProgress } from '../utils/git.js';
import { validateAllPlugins } from './check-plugins.js';
import { initWiki } from './init.js';
import { overviewsWiki } from './overviews.js';
import { updateCollectionEntitiesForFile, diffStats } from './overrides.js';
import { callAgenticModel, isNonRecoverableError, preflightModelCheck } from '../utils/openai-api.js';
import { throwIfStopped, withStopSignals } from '../utils/run-stop.js';
import { createWikiSnapshot, listLeftoverSnapshots, WikiSnapshot } from '../utils/wiki-snapshot.js';
import { asyncPool } from '../utils/async-pool.js';
import { loadIngestionSettings } from '../utils/config.js';
import { extractArchivedAsset, extractBinaryText, isFailedTranscription } from '../core/asset-extractor.js';
import {
  loadSummaryPromptTemplate,
  synthesizeSummary,
  loadCollectionSchemaTemplates,
  filterCompanionFiles,
  compileEntitiesFromSummaries,
  printCompilerStats,
  emitSummaryEvent
} from '../core/compiler-engine.js';
import { addPendingEntities, loadPendingEntities, retryPendingEntities, savePendingEntities, toPendingFailures } from '../core/pending-entities.js';
import { CompilerStats, SummaryFrontmatter } from '../core/types.js';
import { withRun, emitEvent, pageExisted, setRunBaseline, toVaultPath, RunHandle } from '../core/hooks.js';
import { elapsed, logger } from '../utils/logger.js';

const log = logger.withTag('resync');

const GENERATED_DIRS: { dir: string; kind: string }[] = [
  { dir: 'summaries', kind: 'summary' },
  { dir: 'collections', kind: 'entity' },
  { dir: 'overviews', kind: 'overview' },
];

/**
 * Lists vault-relative markdown pages under the generated wiki folders.
 */
function listGeneratedPages(wikiDir: string): Map<string, string> {
  const pages = new Map<string, string>();
  const walk = (dir: string, kind: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, kind);
      // index.md files are rebuilt by overviewsWiki and are not content pages
      else if (entry.name.endsWith('.md') && entry.name !== 'index.md') pages.set(toVaultPath(full), kind);
    }
  };
  for (const { dir, kind } of GENERATED_DIRS) walk(path.join(wikiDir, dir), kind);
  return pages;
}

/**
 * Recreates the wiki by re-summarizing and re-compiling from existing assets.
 */
export async function resyncWiki(
  wikiPath: string,
  options?: { pr?: boolean; verbose?: boolean; collection?: string }
): Promise<void> {
  const absolutePath = path.resolve(wikiPath);
  return withRun(
    absolutePath,
    'resync',
    { pr: options?.pr !== false, verbose: !!options?.verbose, collection: options?.collection ?? null },
    (run) => withStopSignals(() => runResync(absolutePath, run, options))
  );
}

async function runResync(
  wikiPath: string,
  run: RunHandle,
  options?: { pr?: boolean; verbose?: boolean; collection?: string }
): Promise<void> {
  const pr = options?.pr !== false;
  enableGitCommits(pr);
  const absolutePath = path.resolve(wikiPath);

  // Implicitly create folders/files for the wiki if missing
  await initWiki(absolutePath, { overwrite: false });

  // Run check-plugin implicitly on all plugins before resync
  await validateAllPlugins(absolutePath);

  // Preflight check model endpoint connectivity & credentials before modifying vault
  run.setStage('preflight');
  await preflightModelCheck();

  const wikiDir = path.join(absolutePath, 'wiki');
  const { concurrency, maxSummariesPerEntity, maxEntityWords } = loadIngestionSettings(absolutePath);
  const { queuedGitCommit, awaitGitCommits } = createGitCommitQueue();

  const assetsDirParent = path.join(wikiDir, 'assets');

  const initialBranch = gitGetCurrentBranch(absolutePath);
  let branchName = '';
  if (pr) {
    const timestamp = new Date().toISOString()
      .replace(/[-:]/g, '')
      .replace('T', '-')
      .split('.')[0];
    branchName = `resync-${timestamp}`;
    gitCreateBranch(absolutePath, branchName);
  }

  let snapshot: WikiSnapshot | undefined;
  try {
    if (!fs.existsSync(assetsDirParent)) {
      log.info('No assets folder found. Cannot resync.');
      run.skip('no_assets');
      return;
    }

  // Load plugin schemas
  const schemasDir = path.join(absolutePath, 'plugins', 'collections');
  const activeSchemas = fs.existsSync(schemasDir)
    ? fs.readdirSync(schemasDir).filter(f => fs.statSync(path.join(schemasDir, f)).isDirectory())
    : [];

  let schemasToCompile = [...activeSchemas];
  if (options?.collection) {
    if (!activeSchemas.includes(options.collection)) {
      throw new Error(`Collection '${options.collection}' not found in active plugins.`);
    }
    schemasToCompile = [options.collection];
  }

  // Keep a copy of the current pages, so a failed or stopped resync can restore them
  for (const leftover of listLeftoverSnapshots(absolutePath)) {
    log.warn(`Found the wiki backup of an interrupted resync: ${leftover}. Delete it if you don't need it.`);
  }
  snapshot = createWikiSnapshot(absolutePath);

  // 1. Clear generated folders
  log.info('Cleaning generated folders...');
  const pagesBefore = listGeneratedPages(wikiDir);
  setRunBaseline(pagesBefore.keys());
  const clearedDirs = options?.collection
    ? [`wiki/collections/${options.collection}`, 'wiki/overviews']
    : ['wiki/summaries', 'wiki/collections', 'wiki/overviews'];
  const summariesDir = path.join(wikiDir, 'summaries');
  if (!options?.collection) {
    if (fs.existsSync(summariesDir)) {
      fs.rmSync(summariesDir, { recursive: true, force: true });
    }
    fs.mkdirSync(summariesDir, { recursive: true });
  } else {
    if (!fs.existsSync(summariesDir)) {
      fs.mkdirSync(summariesDir, { recursive: true });
    }
  }

  const collectionsDir = path.join(wikiDir, 'collections');
  if (options?.collection) {
    const targetCollDir = path.join(collectionsDir, options.collection);
    if (fs.existsSync(targetCollDir)) {
      fs.rmSync(targetCollDir, { recursive: true, force: true });
    }
    fs.mkdirSync(targetCollDir, { recursive: true });
  } else {
    if (fs.existsSync(collectionsDir)) {
      fs.rmSync(collectionsDir, { recursive: true, force: true });
    }
    fs.mkdirSync(collectionsDir, { recursive: true });
  }

  // Rebuilt collections start without queued retries
  savePendingEntities(
    absolutePath,
    options?.collection ? loadPendingEntities(absolutePath).filter(e => e.collection !== options.collection) : []
  );

  const overviewsDir = path.join(wikiDir, 'overviews');
  if (fs.existsSync(overviewsDir)) {
    fs.rmSync(overviewsDir, { recursive: true, force: true });
  }
  fs.mkdirSync(overviewsDir, { recursive: true });
  emitEvent('wiki.cleared', {
    scope: options?.collection ? 'collection' : 'all',
    collection: options?.collection ?? null,
    dirs: clearedDirs,
    removed_count: [...pagesBefore.keys()].filter(p => clearedDirs.some(d => p.startsWith(`${d}/`))).length,
  });

  // 2. Discover timeline events (daily ingestions and overrides)
  const timelineEvents: (
    | { type: 'ingestion'; timestamp: string; dateFolder: string }
    | { type: 'override'; timestamp: string; dirPath: string }
  )[] = [];

  const assetEntries = fs.existsSync(assetsDirParent) ? fs.readdirSync(assetsDirParent) : [];
  for (const entry of assetEntries) {
    const fullPath = path.join(assetsDirParent, entry);
    if (fs.statSync(fullPath).isDirectory() && /^\d{8}-\d{6}$/.test(entry) && entry !== 'overrides') {
      timelineEvents.push({
        type: 'ingestion',
        timestamp: entry,
        dateFolder: entry,
      });
    }
  }

  const overridesDir = path.join(assetsDirParent, 'overrides');
  if (fs.existsSync(overridesDir)) {
    const overrideEntries = fs.readdirSync(overridesDir);
    for (const entry of overrideEntries) {
      const fullPath = path.join(overridesDir, entry);
      if (fs.statSync(fullPath).isDirectory() && /^\d{8}-\d{6}$/.test(entry)) {
        timelineEvents.push({
          type: 'override',
          timestamp: entry,
          dirPath: fullPath,
        });
      }
    }
  }

  timelineEvents.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  const summaryMap = new Map<string, { summaryPath: string; frontmatter: SummaryFrontmatter }>();
  if (options?.collection && fs.existsSync(summariesDir)) {
    const files = fs.readdirSync(summariesDir).filter(f => f.endsWith('.md'));
    for (const file of files) {
      const summaryPath = path.join(summariesDir, file);
      try {
        const content = fs.readFileSync(summaryPath, 'utf8');
        const frontmatter = parseFrontmatterFromString(content);
        if (frontmatter && Array.isArray(frontmatter.assets)) {
          for (const asset of frontmatter.assets) {
            summaryMap.set(asset, { summaryPath, frontmatter: frontmatter as SummaryFrontmatter });
          }
        }
      } catch (err: any) {
        log.warn(`Failed to parse existing summary at ${summaryPath}:`, err.message);
      }
    }
  }

  const { summaryPrompt } = loadSummaryPromptTemplate(absolutePath);
  const schemaTemplates = loadCollectionSchemaTemplates(absolutePath, schemasToCompile);

  // Pre-calculate total summaries
  let totalSummaries = 0;
  for (const event of timelineEvents) {
    if (event.type === 'ingestion') {
      const processedPath = path.join(assetsDirParent, event.dateFolder, 'processed');
      if (fs.existsSync(processedPath)) {
        const sourcesFiles = fs.readdirSync(processedPath).filter(f => !f.startsWith('.'));
        const { filesToProcess } = filterCompanionFiles(sourcesFiles);
        totalSummaries += filesToProcess.length;
      }
    }
  }

  const stats: CompilerStats = {
    summariesSuccess: 0,
    summariesFailed: 0,
    entitiesSuccess: {},
    entitiesFailed: {},
    overviewsSuccess: 0,
    overviewsFailed: 0,
    indexesSuccess: 0,
    indexesFailed: 0,
  };
  run.setResult({ stats });

  for (const schemaName of schemasToCompile) {
    stats.entitiesSuccess[schemaName] = 0;
    stats.entitiesFailed[schemaName] = 0;
  }

  let summaryIdx = 0;

  // 3. Process events chronologically
  for (const event of timelineEvents) {
    if (event.type === 'ingestion') {
      log.info(`[${event.timestamp}] Processing ingestion...`);
      const processedPath = path.join(assetsDirParent, event.dateFolder, 'processed');
      const sourcesPath = path.join(assetsDirParent, event.dateFolder, 'sources');

      if (!fs.existsSync(processedPath)) continue;

      const sourcesFiles = fs.readdirSync(processedPath).filter(f => !f.startsWith('.'));
      const { filesToProcess, mdFiles } = filterCompanionFiles(sourcesFiles);

      const currentSummaries: { summaryPath: string; frontmatter: SummaryFrontmatter }[] = [];

      await asyncPool(concurrency, filesToProcess, async (file) => {
        throwIfStopped();
        const ext = path.extname(file).toLowerCase();
        const baseName = path.basename(file, ext);
        const summaryStartTime = Date.now();

        const extracted = extractArchivedAsset(
          file,
          { processedPath, sourcesPath, dateFolder: event.dateFolder },
          mdFiles
        );

        let summaryItem: { summaryPath: string; frontmatter: SummaryFrontmatter } | null = null;
        const matchingKey = `wiki/assets/${event.dateFolder}/processed/${file}`;

        if (options?.collection && summaryMap.has(matchingKey)) {
          summaryItem = summaryMap.get(matchingKey)!;
          stats.summariesSuccess++;
        } else {
          run.setStage('summaries');
          try {
            if (isFailedTranscription(extracted.rawText)) {
              // Older versions archived a placeholder when OCR/STT failed: read the original again
              log.info(`Extracting text again from ${file} (failed during ingestion)...`);
              extracted.rawText = (await extractBinaryText(path.join(processedPath, file), absolutePath)).text;
              fs.writeFileSync(path.join(sourcesPath, `${baseName}_transcription.txt`), extracted.rawText, 'utf8');
            }
            const { frontmatter, fullMarkdown, frontmatterRepaired } = await synthesizeSummary(
              extracted.rawText,
              extracted.companionMetadata,
              baseName,
              summaryPrompt,
              extracted.referencedAssets
            );

            const summaryFilename = toSafeFilename(frontmatter.title);
            const summaryPath = path.join(summariesDir, summaryFilename);
            const existed = pageExisted(summaryPath);
            fs.writeFileSync(summaryPath, fullMarkdown, 'utf8');
            await queuedGitCommit(summaryPath, `Added summary for ${frontmatter.title}`);
            stats.summariesSuccess++;
            emitSummaryEvent({
              summaryPath,
              frontmatter,
              existed,
              activeSchemas: schemasToCompile,
              schemaTemplates,
              frontmatterRepaired,
              durationMs: Date.now() - summaryStartTime,
            });
            summaryItem = { summaryPath, frontmatter };
          } catch (e: any) {
            if (isNonRecoverableError(e)) {
              throw e;
            }
            log.error(`LLM synthesis failed for asset ${file}:`, e.message);
            stats.summariesFailed++;
            emitEvent('summary.failed', { asset: matchingKey, error: e.message });
          }
        }

        if (summaryItem) {
          summaryIdx++;
          log.info(`[${event.timestamp}] [summaries ${summaryIdx}/${totalSummaries}] ${path.basename(summaryItem.summaryPath, '.md')} done in ${elapsed(summaryStartTime)}`);
          currentSummaries.push(summaryItem);
        }
      });

      // Extract, deduplicate, and compile entity pages for this ingestion event with bounded concurrency
      if (currentSummaries.length > 0) {
        run.setStage('entities');
        const { failures, fatalError } = await compileEntitiesFromSummaries({
          summaries: currentSummaries,
          activeSchemas: schemasToCompile,
          schemaTemplates,
          concurrency,
          maxSummariesPerBatch: maxSummariesPerEntity,
          maxEntityWords,
          absoluteWikiRoot: absolutePath,
          stats,
          commitPrefix: 'Resynced',
          progressPrefix: `[${event.timestamp}] `,
          queuedGitCommit,
          verbose: options?.verbose,
        });
        if (fatalError) throw fatalError;
        addPendingEntities(absolutePath, toPendingFailures(failures));
      }
    } else if (event.type === 'override') {
      log.info(`[${event.timestamp}] Replaying overrides...`);
      const overridesJsonPath = path.join(event.dirPath, 'overrides.json');
      if (!fs.existsSync(overridesJsonPath)) continue;

      let overridesList: { file: string; diff: string }[] = [];
      try {
        overridesList = JSON.parse(fs.readFileSync(overridesJsonPath, 'utf8'));
      } catch (err: any) {
        log.warn(`Failed to read overrides JSON at ${overridesJsonPath}:`, err.message);
        continue;
      }

      for (const override of overridesList) {
        const fullFilePath = path.join(absolutePath, override.file);
        const originalContent = fs.existsSync(fullFilePath) ? fs.readFileSync(fullFilePath, 'utf8') : '';

        log.info(`Re-applying override to ${override.file} via LLM`);
        const systemPrompt = `You are a precision text-rewriting agent. Your task is to take an original markdown document and logically apply a git diff to it.\nEnsure you return the full updated markdown document. Do not include any explanation or markdown code block wraps.`;
        const userPrompt = `Here is the original markdown document:\n<<<<ORIGINAL_DOCUMENT>>>>\n${originalContent}\n<<<<END_ORIGINAL_DOCUMENT>>>>\n\nHere is the git diff containing the edits:\n<<<<GIT_DIFF>>>>\n${override.diff}\n<<<<END_GIT_DIFF>>>>\n\nPlease logically apply the changes from the git diff to the original markdown document and return the complete updated document.`;

        let recreatedContent = '';
        try {
          const response = await callAgenticModel([
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ]);
          recreatedContent = cleanMarkdownResponse(response);
          fs.writeFileSync(fullFilePath, recreatedContent, 'utf8');
          await queuedGitCommit(fullFilePath, `Re-applied override for ${path.basename(override.file)}`);

          const originalFm = parseFrontmatterFromString(originalContent);
          const newFm = parseFrontmatterFromString(recreatedContent);
          const isFmChanged = JSON.stringify(originalFm) !== JSON.stringify(newFm);

          let affectedEntities: Awaited<ReturnType<typeof updateCollectionEntitiesForFile>> = [];
          if (isFmChanged) {
            log.info(`Frontmatter changed for ${override.file} during override replay. Updating concerned collection entities...`);
            affectedEntities = await updateCollectionEntitiesForFile(absolutePath, override.file, newFm, recreatedContent, options?.verbose);
          }
          emitEvent('override.applied', {
            path: override.file,
            ...diffStats(override.diff),
            frontmatter_changed: isFmChanged,
            affected_entities: affectedEntities,
            snapshot: toVaultPath(overridesJsonPath),
            replay: true,
          });
        } catch (e: any) {
          if (isNonRecoverableError(e)) {
            throw e;
          }
          log.error(`Failed to replay override for ${override.file}:`, e.message);
          emitEvent('override.skipped', { path: override.file, reason: 'llm_failed', replay: true });
        }
      }
    }
  }

  throwIfStopped();
  if (totalSummaries > 0 && stats.summariesSuccess === 0) {
    throw new Error(`Resync failed: 0 of ${totalSummaries} summaries could be generated.`);
  }

  // Give cards that failed in this or an earlier run another chance
  run.setStage('entities');
  await retryPendingEntities({
    absoluteWikiRoot: absolutePath,
    schemaTemplates,
    concurrency,
    maxSummariesPerBatch: maxSummariesPerEntity,
    maxEntityWords,
    stats,
    queuedGitCommit,
    verbose: options?.verbose,
  });
  await awaitGitCommits();

  // 4. Overviews & Indexes
  run.setStage('overviews');
  await overviewsWiki(absolutePath, undefined, { verbose: options?.verbose });
  enableGitCommits(pr);

  // Pages that existed before the wipe but were not regenerated are gone for good
  const pagesAfter = listGeneratedPages(wikiDir);
  for (const [page, kind] of pagesBefore) {
    if (!pagesAfter.has(page)) emitEvent('page.deleted', { path: page, kind });
  }

  // The rebuild is complete; from here on there is nothing to restore
  snapshot.remove();
  snapshot = undefined;

  printCompilerStats(stats, schemasToCompile, totalSummaries, 'Resync');

  run.setStage('git');
  if (pr && branchName) {
    gitCommitAll(absolutePath, 'wiki', 'Resync: removed stale pages, updated overviews and indexes');
    gitCreatePR(absolutePath, branchName);
  }
} catch (err: any) {
  await awaitGitCommits();
  if (snapshot) {
    try {
      snapshot.restore();
      const branchDeleted = !!branchName && gitDiscardBranch(absolutePath, initialBranch, branchName);
      snapshot.remove();
      log.info('Resync did not finish. The wiki was restored to its state before the run.');
      emitEvent('git.rolled_back', { restored_branch: initialBranch, branch_deleted: branchDeleted ? branchName : null });
    } catch (e: any) {
      log.error(`Could not restore the wiki: ${e.message}. Your previous pages are in ${snapshot.dir}.`);
    }
  } else if (branchName) {
    gitKeepProgress(absolutePath, initialBranch, branchName);
  }
  throw err;
}
}

