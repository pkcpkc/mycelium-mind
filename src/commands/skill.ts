import * as fs from 'fs';
import * as path from 'path';
import { projectRootDir } from '../utils/config.js';

export interface SkillOptions {
  dir?: string;
  force?: boolean;
}

/**
 * Installs the `mm-wiki` agent skill into a vault, so agents working there can search its wiki.
 * Returns the folder it was written to.
 */
export function installSkill(wikiPath: string, options: SkillOptions = {}): string {
  const vault = path.resolve(wikiPath);
  if (!fs.existsSync(vault)) throw new Error(`No such folder: ${vault}`);
  const target = path.join(path.resolve(vault, options.dir ?? path.join('.agents', 'skills')), 'mm-wiki');
  if (fs.existsSync(target) && !options.force) {
    throw new Error(`The skill already exists at ${target}. Use --force to overwrite it.`);
  }
  fs.cpSync(path.join(projectRootDir, 'skills', 'mm-wiki'), target, { recursive: true });
  return target;
}

/** CLI Command: Skill */
export function skillWiki(wikiPath: string, options: SkillOptions = {}): void {
  try {
    console.log(`Installed the mm-wiki skill to ${installSkill(wikiPath, options)}`);
  } catch (err: any) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}
