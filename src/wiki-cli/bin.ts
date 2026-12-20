#!/usr/bin/env node
import { buildSpec, runProcess } from 'openapi-cli-kit';
import { handlers } from './handlers.js';
import { wikiCli } from './spec.js';

// `mm-wiki list | head` closes the pipe early: that is no error
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(0);
  throw err;
});

await runProcess(buildSpec(wikiCli), handlers());
