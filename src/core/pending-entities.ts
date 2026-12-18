import * as fs from 'fs';
import * as path from 'path';
import { CompilerStats } from './types.js';
import {
  compileGroupedEntityTasks,
  FailedEntityTask,
  GroupedEntityTask,
  SchemaTemplateInfo,
} from './compiler-engine.js';

/**
 * An entity card whose compilation failed, with the summaries still to be merged into it.
 */
export interface PendingEntity {
  collection: string;
  name: string;
  /** Vault-relative summary paths. */
  summaries: string[];
  error: string;
}

/**
 * Lives under wiki/assets so it is committed and merged together with the
 * summaries it refers to. Hidden, so MkDocs and watch mode ignore it.
 */
export function pendingEntitiesPath(absoluteWikiRoot: string): string {
  return path.join(absoluteWikiRoot, 'wiki', 'assets', '.pending-entities.json');
}

const keyOf = (collection: string, name: string) => `${collection}::${name.toLowerCase().trim()}`;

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
    console.warn(`Could not read pending entity cards (${e.message}). Moved the file to ${backup}.`);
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
  failures: { schemaName: string; entityName: string; summaryPaths: string[]; error: string }[]
): void {
  if (failures.length === 0) return;
  const entries = new Map(loadPendingEntities(absoluteWikiRoot).map((e) => [keyOf(e.collection, e.name), e]));
  for (const failure of failures) {
    const key = keyOf(failure.schemaName, failure.entityName);
    const summaries = failure.summaryPaths.map((p) =>
      path.relative(absoluteWikiRoot, p).split(path.sep).join('/')
    );
    const existing = entries.get(key);
    entries.set(key, {
      collection: failure.schemaName,
      name: existing?.name ?? failure.entityName,
      summaries: [...new Set([...(existing?.summaries ?? []), ...summaries])],
      error: failure.error,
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
 * Retries all queued cards once. Cards that fail again stay queued.
 */
export async function retryPendingEntities(options: {
  absoluteWikiRoot: string;
  schemaTemplates: Record<string, SchemaTemplateInfo | null>;
  concurrency: number;
  maxSummariesPerBatch: number;
  stats: CompilerStats;
  queuedGitCommit: (filePath: string, message: string) => Promise<void>;
  verbose?: boolean;
}): Promise<void> {
  const { absoluteWikiRoot, schemaTemplates, stats } = options;
  const queued = loadPendingEntities(absoluteWikiRoot);
  if (queued.length === 0) return;

  const kept: PendingEntity[] = [];
  const tasks: GroupedEntityTask[] = [];
  for (const entry of queued) {
    const label = `${entry.name} (${entry.collection})`;
    if (!schemaTemplates[entry.collection]) {
      // Not part of this run (e.g. resync --collection): keep. Plugin removed: drop.
      if (fs.existsSync(path.join(absoluteWikiRoot, 'plugins', 'collections', entry.collection))) {
        kept.push(entry);
      } else {
        console.warn(`Dropping pending card ${label}: its collection is no longer installed.`);
      }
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
      console.warn(`Dropping pending card ${label}: its source summaries no longer exist.`);
      continue;
    }
    tasks.push({ schemaName: entry.collection, entityName: entry.name, sources });
  }

  // Every failure of this run is in the queue, so only count the ones that fail again
  for (const schemaName of Object.keys(stats.entitiesFailed)) stats.entitiesFailed[schemaName] = 0;

  if (tasks.length > 0) console.log(`\nRetrying ${tasks.length} entity card(s) that failed earlier...`);
  const { failures, fatalError } = await compileGroupedEntityTasks({
    ...options,
    tasks,
    commitPrefix: 'Retried',
    onEntityCompiled: (schemaName, entityName, _sources, duration, idx, total) => {
      console.log(`[Retry] [${schemaName} ${idx}/${total}] ${entityName} done in ${duration}s`);
    },
  });
  // Failures are queued again with only the summaries that are still missing
  savePendingEntities(absoluteWikiRoot, kept);
  addPendingEntities(absoluteWikiRoot, toPendingFailures(failures));
  if (fatalError) throw fatalError;

  if (failures.length > 0) {
    console.warn(`${failures.length} entity card(s) still failed. They are saved and will be retried on the next sync.`);
  }
}
