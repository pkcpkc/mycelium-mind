import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';

// 1. Start from an empty build dir so outputs of deleted sources don't linger
fs.rmSync('build', { recursive: true, force: true });

// 2. Run typescript compiler
console.log('Compiling TypeScript...');
execSync('npx tsc', { stdio: 'inherit' });

// 3. Helper to copy directory recursively
function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

// 4. Copy assets
console.log('Copying assets...');
fs.copyFileSync(
  'src/utils/collection-cloud-template.md',
  'build/utils/collection-cloud-template.md'
);
copyDir('src/commands/assets', 'build/commands/assets');
copyDir('library', 'build/library');

// 5. Write the mm-wiki OpenAPI contract and its skill's command reference
console.log('Generating the mm-wiki contract and skill reference...');
const { writeCli } = await import('openapi-cli-kit');
const { wikiCliEntry } = await import('../build/wiki-cli/entry.js');
writeCli(wikiCliEntry);

// 6. tsc drops the executable bit, which breaks the bins when the package is npm-linked
for (const bin of ['build/cli.js', 'build/wiki-cli/bin.js']) fs.chmodSync(bin, 0o755);
console.log('Build completed successfully!');
