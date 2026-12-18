import * as fs from 'fs';
import * as path from 'path';
import { pendingEntitiesPath } from '../core/pending-entities.js';

const PREFIX = '.mm-resync-backup-';
const GENERATED_DIRS = ['summaries', 'collections', 'overviews'];
const GENERATED_FILES = ['index.md', 'tags.md'];

export interface WikiSnapshot {
  dir: string;
  restore: () => void;
  remove: () => void;
}

/**
 * Lists backups left behind by a resync that was killed before it could restore or finish.
 */
export function listLeftoverSnapshots(absoluteWikiRoot: string): string[] {
  return fs.readdirSync(absoluteWikiRoot).filter((f) => f.startsWith(PREFIX)).map((f) => path.join(absoluteWikiRoot, f));
}

/**
 * Copies all generated wiki content, including uncommitted changes, into a git-ignored folder in the vault.
 */
export function createWikiSnapshot(absoluteWikiRoot: string): WikiSnapshot {
  const wikiDir = path.join(absoluteWikiRoot, 'wiki');
  const pendingFile = pendingEntitiesPath(absoluteWikiRoot);
  const dir = fs.mkdtempSync(path.join(absoluteWikiRoot, PREFIX));
  fs.writeFileSync(path.join(dir, '.gitignore'), '*\n');

  const copy = (from: string, to: string) => {
    if (fs.existsSync(from)) fs.cpSync(from, to, { recursive: true, preserveTimestamps: true });
  };
  for (const name of [...GENERATED_DIRS, ...GENERATED_FILES]) copy(path.join(wikiDir, name), path.join(dir, name));
  copy(pendingFile, path.join(dir, path.basename(pendingFile)));

  return {
    dir,
    restore: () => {
      for (const name of GENERATED_DIRS) fs.rmSync(path.join(wikiDir, name), { recursive: true, force: true });
      for (const name of [...GENERATED_DIRS, ...GENERATED_FILES]) copy(path.join(dir, name), path.join(wikiDir, name));
      fs.rmSync(pendingFile, { force: true });
      copy(path.join(dir, path.basename(pendingFile)), pendingFile);
    },
    remove: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}
