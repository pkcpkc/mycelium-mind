#!/usr/bin/env node
// Runs mm-wiki when it may not be on the PATH: from the PATH, else from a node_modules/.bin at or
// above the current folder. Installed inside a vault, it also uses that vault by default.
// It downloads nothing. Usage: node scripts/mm-wiki.mjs <command> [arguments]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const above = (start, test) => {
  for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
    if (test(dir)) return dir;
    if (dir === path.dirname(dir)) return null;
  }
};
const hasWiki = (dir) => fs.existsSync(path.join(dir, 'wiki'));

const env = { ...process.env };
if (!env.MM_VAULT && !above(process.cwd(), hasWiki)) {
  const vault = above(path.dirname(fileURLToPath(import.meta.url)), hasWiki);
  if (vault) env.MM_VAULT = vault;
}

const windows = process.platform === 'win32';
const names = windows ? ['mm-wiki.cmd', 'mm-wiki.exe'] : ['mm-wiki'];
const local = above(process.cwd(), (dir) => fs.existsSync(path.join(dir, 'node_modules', '.bin', names[0])));
const folders = [...(env.PATH ?? env.Path ?? '').split(path.delimiter), ...(local ? [path.join(local, 'node_modules', '.bin')] : [])];
const binary = folders.filter(Boolean).flatMap((dir) => names.map((n) => path.join(dir, n))).find((file) => fs.existsSync(file));

if (!binary) {
  console.error('error: mm-wiki is not installed\nhint: Ask the user to run: npm install -g mycelium-mind');
  process.exit(4);
}
// A .cmd file needs the shell, which would interpret the arguments: run the script it wraps instead
const script = windows && path.join(path.dirname(binary), path.basename(path.dirname(binary)) === '.bin' ? '..' : 'node_modules', 'mycelium-mind', 'build', 'wiki-cli', 'bin.js');
const [command, args] = script && fs.existsSync(script) ? [process.execPath, [script, ...process.argv.slice(2)]] : [binary, process.argv.slice(2)];
const run = spawnSync(command, args, { stdio: 'inherit', env });
if (run.error) console.error(`error: cannot run ${binary}: ${run.error.message}`);
process.exit(run.status ?? 5);
