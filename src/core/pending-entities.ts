import * as fs from 'fs';
import * as path from 'path';
import { CompilerStats } from './types.js';
import {
  compileGroupedEntityTasks,
  FailedEntityTask,
  GroupedEntityTask,
  SchemaTemplateInfo,
} from './compiler-engine.js';
import { logger } from '../utils/logger.js';

const log = logger.withTag('retry');

/**
 * An entity card whose compilation failed, with the summaries still to be merged into it.
 */
export interface PendingEntity {
  collection: string;
  name: string;
  /** Vault-relative summary paths. */
  summaries: string[];
  error: string;
  /** Number of runs in a row whose retry failed without merging any summary. Missing means none. */
  attempts?: number;
}

/** After this many runs a card is no longer retried automatically, only by `mm lint --fix`. */
export const MAX_AUTO_RETRIES = 3;

export function isRetryable(entry: PendingEntity): boolean {
  return (entry.attempts ?? 0) < MAX_AUTO_RETRIES;
}

/**
 * Lives under wiki/assets so it is committed and merged together with the
 * summaries it refers to. Hidden, so MkDocs and watch mode ignore it.
 */
export function pendingEntitiesPath(absoluteWikiRoot: string): string {
  return path.join(absoluteWikiRoot, 'wiki', 'assets', '.pending-entities.json');
}

export const pendingKey = (collection: string, name: string) => `${collection}::${name.toLowerCase().trim()}`;

export function loadPendingEntities(absoluteWikiRoot: string): PendingEntity[] {
  const file = pendingEntitiesPath(absoluteWikiRoot);
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed)) throw new Error('expected a list');
    return parsed.filter(
      (e) => typeof e?.collection === 'string' && typeof e?.name === 'string' && Array.isArray(e?.summaries)
    );
  } catch (e: any) {
    // Keep the unreadable file for inspection instead of overwriting it on the next save
    const backup = `${file}.invalid`;
    fs.renameSync(file, backup);
    log.warn(`Could not read pending entity cards (${e.message}). Moved the file to ${backup}.`);
    return [];
  }
}

export function savePendingEntities(absoluteWikiRoot: string, entries: PendingEntity[]): void {
  const file = pendingEntitiesPath(absoluteWikiRoot);
  if (entries.length === 0) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(entries, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * Queues failed cards for a later retry, merging with entries already queued.
 */
export function addPendingEntities(
  absoluteWikiRoot: string,
  failures: { schemaName: string; entityName: string; summaryPaths: string[]; error: string; attempts?: number }[]
): void {
  if (failures.length === 0) return;
  const entries = new Map(loadPendingEntities(absoluteWikiRoot).map((e) => [pendingKey(e.collection, e.name), e]));
  for (const failure of failures) {
    const key = pendingKey(failure.schemaName, failure.entityName);
    const summaries = failure.summaryPaths.map((p) =>
      path.relative(absoluteWikiRoot, p).split(path.sep).join('/')
    );
    const existing = entries.get(key);
    entries.set(key, {
      collection: failure.schemaName,
      name: existing?.name ?? failure.entityName,
      summaries: [...new Set([...(existing?.summaries ?? []), ...summaries])],
      error: failure.error,
      attempts: failure.attempts ?? existing?.attempts,
    });
  }
  savePendingEntities(absoluteWikiRoot, [...entries.values()]);
}

/**
 * Converts compile failures to the input of addPendingEntities.
 */
export function toPendingFailures(failures: FailedEntityTask[]) {
  return failures.map((f) => ({
    schemaName: f.schemaName,
    entityName: f.entityName,
    summaryPaths: f.sources.map((s) => s.summaryPath),
    error: f.error,
  }));
}

/**
 * Retries the queued cards once. Cards that fail again stay queued, but are skipped after
 * MAX_AUTO_RETRIES runs unless they are selected with `only`.
 */
export async function retryPendingEntities(options: {
  absoluteWikiRoot: string;
  schemaTemplates: Record<string, SchemaTemplateInfo | null>;
  concurrency: number;
  maxSummariesPerBatch: number;
  maxEntityWords?: number;
  minCondensedShare?: number;
  stats: CompilerStats;
  queuedGitCommit: (filePath: string, message: string) => Promise<void>;
  /** Keys (see pendingKey) of the only cards to retry, also if they failed too often before. */
  only?: Set<string>;
}): Promise<void> {
  const { absoluteWikiRoot, schemaTemplates, stats } = options;
  const queued = loadPendingEntities(absoluteWikiRoot);
  if (queued.length === 0) return;

  const kept: PendingEntity[] = [];
  const tasks: GroupedEntityTask[] = [];
  const before = new Map<string, { attempts: number; sources: number; error: string }>();
  const givenUp: PendingEntity[] = [];
  for (const entry of queued) {
    const label = `${entry.name} (${entry.collection})`;
    if (!schemaTemplates[entry.collection]) {
      // Not part of this run (e.g. resync --collection): keep. Plugin removed: drop.
      if (fs.existsSync(path.join(absoluteWikiRoot, 'plugins', 'collections', entry.collection))) {
        kept.push(entry);
      } else {
        log.warn(`Dropping pending card ${label}: its collection is no longer installed.`);
      }
      continue;
    }
    if (options.only) {
      if (!options.only.has(pendingKey(entry.collection, entry.name))) {
        kept.push(entry);
        continue;
      }
    } else if (!isRetryable(entry)) {
      kept.push(entry);
      if (schemaTemplates[entry.collection]) givenUp.push(entry);
      continue;
    }
    const sources = entry.summaries
      .map((s) => path.join(absoluteWikiRoot, s))
      .filter((p) => fs.existsSync(p))
      .map((p) => ({
        summaryTitle: path.basename(p, path.extname(p)),
        summaryPath: p,
        summaryContent: fs.readFileSync(p, 'utf8'),
      }));
    if (sources.length === 0) {
      log.warn(`Dropping pending card ${label}: its source summaries no longer exist.`);
      continue;
    }
    before.set(pendingKey(entry.collection, entry.name), {
      attempts: entry.attempts ?? 0,
      sources: sources.length,
      error: entry.error,
    });
    tasks.push({ schemaName: entry.collection, entityName: entry.name, sources });
  }

  // Every failure of this run is in the queue, so only count the ones that fail again
  for (const schemaName of Object.keys(stats.entitiesFailed)) stats.entitiesFailed[schemaName] = 0;
  for (const entry of givenUp) stats.entitiesFailed[entry.collection]++;
  if (givenUp.length > 0) {
    log.warn(
      `${givenUp.length} entity card(s) failed in ${MAX_AUTO_RETRIES} runs and are no longer retried: ` +
        `${givenUp.map((e) => `${e.name} (${e.collection})`).join(', ')}. Run \`mm lint --fix\` to try again.`
    );
  }

  if (tasks.length > 0) log.info(`Retrying ${tasks.length} entity card(s) that failed earlier...`);
  const { failures, fatalError } = await compileGroupedEntityTasks({
    ...options,
    tasks,
    commitPrefix: 'Retried',
    progressPrefix: '[retry] ',
  });
  // Failures are queued again with only the summaries that are still missing
  savePendingEntities(absoluteWikiRoot, kept);
  addPendingEntities(
    absoluteWikiRoot,
    toPendingFailures(failures).map((f) => {
      const previous = before.get(pendingKey(f.schemaName, f.entityName))!;
      // Large cards can need several runs, so only runs without any progress count
      const attempts = f.summaryPaths.length < previous.sources ? 0 : previous.attempts;
      // A stopped run or an unusable endpoint says nothing about the card
      return fatalError ? { ...f, attempts, error: previous.error } : { ...f, attempts: attempts + 1 };
    })
  );
  if (fatalError) throw fatalError;

  if (failures.length > 0) {
    log.warn(`${failures.length} entity card(s) still failed. They stay queued. See \`mm lint\`.`);
  }
}
