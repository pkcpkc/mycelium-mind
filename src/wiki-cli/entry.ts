import * as path from 'path';
import { fileURLToPath } from 'url';
import type { CliEntry } from 'openapi-cli-kit';
import { handlers } from './handlers.js';
import { wikiCli } from './spec.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** What `writeCli` generates (in `scripts/build.js`) and `cliProblems` checks (in the tests). */
export const wikiCliEntry: CliEntry = {
  def: wikiCli,
  handlers,
  specFile: path.join(root, 'build', 'wiki-cli', 'mm-wiki.openapi.json'),
  skillDir: path.join(root, 'skills', 'mm-wiki'),
  source: 'src/wiki-cli/spec.ts',
};
