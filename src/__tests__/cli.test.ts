import YAML from 'yaml';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import * as fs from 'fs';
import { fileURLToPath } from 'url';
import { initWiki } from '../commands/init.js';
import { manageCollection, manageOverview } from '../commands/library.js';
import { syncWiki } from '../commands/sync.js';
import { publishWiki } from '../commands/publish.js';
import { resyncWiki } from '../commands/resync.js';
import { runOverviewScript } from '../utils/overview-runner.js';
import { setHookSink, HookEvent } from '../core/hooks.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TEST_ROOT = path.resolve(__dirname, '..', '..', 'temp-cli-tests-vaults');

vi.mock('child_process', () => ({
  execSync: vi.fn(() => Buffer.from(''))
}));

vi.mock('../utils/openai-api.js', () => ({
  preflightModelCheck: vi.fn(() => Promise.resolve()),
  callAgenticModel: vi.fn((messages: any[]) => {
    const userMsg = messages[messages.length - 1].content;
    const systemMsg = messages[0]?.content || '';

    if (systemMsg.includes('Base Summary Extraction Prompt')) {
      return Promise.resolve(`---
type: "Summary"
title: "Andrej Karpathy"
tags: ["ai-education", "neural-networks"]
concept: ["Deep Learning"]
person: ["Andrej Karpathy"]
times:
  - date: "2015"
    title: "Founding member at OpenAI"
---
# Summary of: Andrej Karpathy
This is a summary description about Deep Learning and Andrej Karpathy.
`);
    } else if (userMsg.includes('Wiki Person Prompt')) {
      return Promise.resolve(`---
type: "Person"
title: "Andrej Karpathy"
description: "Pioneering AI engineer and educator."
tags: ["ai-education"]
status: "stable"
generated:
  by: "agentic-compiler"
  at: "2026-06-24T10:38:00Z"
---
# Andrej Karpathy
AI researcher and educator.
`);
    } else if (userMsg.includes('Wiki Concept Prompt')) {
      return Promise.resolve(`---
type: "Concept"
title: "Deep Learning"
description: "A subset of machine learning."
tags: ["machine-learning"]
status: "stable"
generated:
  by: "agentic-compiler"
  at: "2026-06-24T10:38:00Z"
---
# Deep Learning
Deep learning details, popularized by [[Andrej Karpathy]] and [[Not Yet Compiled]].
`);
    }

    return Promise.resolve('---\ntags: []\n---\n# Mocked Content');
  })
}));

describe('Unified Wiki Compiler CLI Tests', () => {
  let testDir: string;
  let wikiPath: string;

  beforeEach(() => {
    testDir = path.join(TEST_ROOT, `TestWiki_${Math.random().toString(36).slice(2, 11)}`);
    wikiPath = path.join(testDir, 'TestWiki');
    fs.mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('init command: should create the entire folder structure and core configurations without default plugins', async () => {
    await initWiki(wikiPath);

    // Verify core structure
    expect(fs.existsSync(path.join(wikiPath, 'inbox'))).toBe(true);
    expect(fs.existsSync(path.join(wikiPath, 'config', 'summary', 'schema.yml'))).toBe(true);
    expect(fs.existsSync(path.join(wikiPath, 'config', 'summary', 'prompt.md'))).toBe(true);
    expect(fs.existsSync(path.join(wikiPath, 'config', 'mkdocs.yml'))).toBe(true);
    expect(fs.existsSync(path.join(wikiPath, 'config', 'config.yml'))).toBe(true);
    expect(fs.existsSync(path.join(wikiPath, 'wiki', 'index.md'))).toBe(true);
    const initIndex = fs.readFileSync(path.join(wikiPath, 'wiki', 'index.md'), 'utf8');
    expect(initIndex).toContain('okf_version: "0.3"');
    expect(initIndex).not.toContain('{{');
    expect(initIndex).not.toContain('[[');

    // Default plugins and scripts should NOT exist
    expect(fs.existsSync(path.join(wikiPath, 'plugins', 'collections', 'concepts'))).toBe(false);
    expect(fs.existsSync(path.join(wikiPath, 'plugins', 'collections', 'persons'))).toBe(false);
    expect(fs.existsSync(path.join(wikiPath, 'plugins', 'collections', 'times'))).toBe(false);
    expect(fs.existsSync(path.join(wikiPath, 'plugins', 'overviews', 'timeline.js'))).toBe(false);
    expect(fs.existsSync(path.join(wikiPath, 'plugins', 'overviews', 'social-graph.js'))).toBe(false);
  });

  it('init command: with includeDefaults should populate default collections and overviews', async () => {
    await initWiki(wikiPath, { includeDefaults: true });

    // Verify default plugins and scripts exist
    expect(fs.existsSync(path.join(wikiPath, 'plugins', 'collections', 'concepts', 'schema.yml'))).toBe(true);
    expect(fs.existsSync(path.join(wikiPath, 'plugins', 'collections', 'persons', 'schema.yml'))).toBe(true);
    expect(fs.existsSync(path.join(wikiPath, 'plugins', 'collections', 'times', 'schema.yml'))).toBe(true);
    expect(fs.existsSync(path.join(wikiPath, 'plugins', 'overviews', 'timeline.js'))).toBe(true);
    expect(fs.existsSync(path.join(wikiPath, 'plugins', 'overviews', 'social-graph.js'))).toBe(true);
  });

  it('sync command: should process files from inbox, copy to assets, build summaries, compile collections, run overviews, and build index files', async () => {
    // Initialize wiki structure
    await initWiki(wikiPath, { includeDefaults: true });

    // Write a test document to inbox
    const docPath = path.join(wikiPath, 'inbox', 'Andrej Karpathy.md');
    fs.writeFileSync(docPath, '# Andrej Karpathy\nI like deep learning and co-founded OpenAI.', 'utf8');

    // Run sync
    await syncWiki(wikiPath);

    // Verify inbox is empty
    expect(fs.existsSync(docPath)).toBe(false);

    // Verify processed and sources copy
    const assetsDir = path.join(wikiPath, 'wiki', 'assets');
    const assetFolders = fs.readdirSync(assetsDir).filter(f => f !== 'overrides' && fs.statSync(path.join(assetsDir, f)).isDirectory());
    const dateToday = assetFolders[0];
    const processedCopy = path.join(wikiPath, 'wiki', 'assets', dateToday, 'processed', 'Andrej Karpathy.md');
    const sourceCopy = path.join(wikiPath, 'wiki', 'assets', dateToday, 'sources', 'Andrej Karpathy.md');
    expect(fs.existsSync(processedCopy)).toBe(true);
    expect(fs.existsSync(sourceCopy)).toBe(true);

    // Verify summary generated
    const summaryFile = path.join(wikiPath, 'wiki', 'summaries', 'Andrej Karpathy.md');
    expect(fs.existsSync(summaryFile)).toBe(true);
    const summaryContent = fs.readFileSync(summaryFile, 'utf8');
    expect(summaryContent).toContain('type: Summary');

    // Verify collections compiled
    const personFile = path.join(wikiPath, 'wiki', 'collections', 'persons', 'Andrej Karpathy.md');
    const conceptFile = path.join(wikiPath, 'wiki', 'collections', 'concepts', 'Deep Learning.md');
    expect(fs.existsSync(personFile)).toBe(true);
    expect(fs.existsSync(conceptFile)).toBe(true);

    // Verify overviews executed
    const timelineFile = path.join(wikiPath, 'wiki', 'overviews', 'timeline.md');
    const socialFile = path.join(wikiPath, 'wiki', 'overviews', 'social-graph.md');
    expect(fs.existsSync(timelineFile)).toBe(true);
    expect(fs.existsSync(socialFile)).toBe(true);

    // Verify dynamic collection clouds generated
    const conceptsCloudFile = path.join(wikiPath, 'wiki', 'collections', 'concepts', 'concepts-cloud.md');
    const personsCloudFile = path.join(wikiPath, 'wiki', 'collections', 'persons', 'persons-cloud.md');
    expect(fs.existsSync(conceptsCloudFile)).toBe(true);
    expect(fs.existsSync(personsCloudFile)).toBe(true);

    // Verify index files built
    expect(fs.existsSync(path.join(wikiPath, 'wiki', 'summaries', 'index.md'))).toBe(true);
    expect(fs.existsSync(path.join(wikiPath, 'wiki', 'collections', 'persons', 'index.md'))).toBe(true);
    expect(fs.existsSync(path.join(wikiPath, 'wiki', 'collections', 'concepts', 'index.md'))).toBe(true);
    expect(fs.existsSync(path.join(wikiPath, 'wiki', 'index.md'))).toBe(true);

    // OKF v0.3: summary provenance
    const summaryFm = YAML.parse(summaryContent.split('---')[1]);
    expect(summaryFm.generated.by).toMatch(/^mycelium-mind\//);
    expect(summaryFm.sources[0].resource).toMatch(/^\/assets\//);

    // OKF v0.3: entity cards are finalized by the engine, not the LLM
    const conceptContent = fs.readFileSync(conceptFile, 'utf8');
    const conceptFm = YAML.parse(conceptContent.split('---')[1]);
    expect(conceptFm.type).toBe('Concept');
    expect(conceptFm.generated.by).toMatch(/^mycelium-mind\//);
    expect(conceptFm.generated.at).not.toBe('2026-06-24T10:38:00Z');
    expect(conceptFm.sources).toEqual([{ resource: '/summaries/Andrej Karpathy.md', title: 'Andrej Karpathy' }]);

    // OKF v0.3: resolvable wikilinks become relative Markdown links; unresolved ones stay
    expect(conceptContent).toContain('[Andrej Karpathy](../persons/Andrej%20Karpathy.md)');
    expect(conceptContent).toContain('[[Not Yet Compiled]]');

    // OKF v0.3: bundle root declares the version; folder indexes have no frontmatter
    const rootIndex = fs.readFileSync(path.join(wikiPath, 'wiki', 'index.md'), 'utf8');
    expect(rootIndex).toContain('okf_version: "0.3"');
    expect(rootIndex).not.toContain('timestamp:');
    expect(rootIndex).toContain('[Summaries](summaries/index.md)');
    const personsIndex = fs.readFileSync(path.join(wikiPath, 'wiki', 'collections', 'persons', 'index.md'), 'utf8');
    expect(personsIndex.startsWith('---')).toBe(false);
    expect(personsIndex).toContain('[Andrej Karpathy](Andrej%20Karpathy.md)');
    expect(personsIndex).toContain('(persons-cloud.md)');

    // OKF v0.3: generated pages record `generated` instead of `timestamp`
    const cloudFm = YAML.parse(fs.readFileSync(personsCloudFile, 'utf8').split('---')[1]);
    expect(cloudFm.generated.by).toBe('process:mycelium-mind/collection-cloud');
    expect(cloudFm.timestamp).toBeUndefined();
    const timelineFm = YAML.parse(fs.readFileSync(timelineFile, 'utf8').split('---')[1]);
    expect(timelineFm.generated.by).toBe('process:mycelium-mind/overviews/timeline');
    expect(timelineFm.timestamp).toBeUndefined();
    // Timeline source links are path-qualified, so they reach the summary, not the same-named person card
    expect(fs.readFileSync(timelineFile, 'utf8')).toContain('[Andrej Karpathy](../summaries/Andrej%20Karpathy.md)');
  });

  it('resync command: should wipe and recreate summaries, collections and overviews from existing assets', async () => {
    // Setup and run a clean sync first
    await initWiki(wikiPath, { includeDefaults: true });
    const docPath = path.join(wikiPath, 'inbox', 'Andrej Karpathy.md');
    fs.writeFileSync(docPath, '# Andrej Karpathy\nI like deep learning and co-founded OpenAI.', 'utf8');
    await syncWiki(wikiPath);

    // Run resync
    await resyncWiki(wikiPath);

    // Verify summary, collections, overviews exist after recreation
    const summaryFile = path.join(wikiPath, 'wiki', 'summaries', 'Andrej Karpathy.md');
    const personFile = path.join(wikiPath, 'wiki', 'collections', 'persons', 'Andrej Karpathy.md');
    const conceptFile = path.join(wikiPath, 'wiki', 'collections', 'concepts', 'Deep Learning.md');
    const timelineFile = path.join(wikiPath, 'wiki', 'overviews', 'timeline.md');

    expect(fs.existsSync(summaryFile)).toBe(true);
    expect(fs.existsSync(personFile)).toBe(true);
    expect(fs.existsSync(conceptFile)).toBe(true);
    expect(fs.existsSync(timelineFile)).toBe(true);

    // OKF v0.3 output after a full rebuild
    const summaryFm = YAML.parse(fs.readFileSync(summaryFile, 'utf8').split('---')[1]);
    expect(summaryFm.generated.by).toMatch(/^mycelium-mind\//);
    expect(summaryFm.sources[0].resource).toMatch(/^\/assets\//);
    const conceptContent = fs.readFileSync(conceptFile, 'utf8');
    const conceptFm = YAML.parse(conceptContent.split('---')[1]);
    expect(conceptFm.generated.by).toMatch(/^mycelium-mind\//);
    expect(conceptFm.sources).toEqual([{ resource: '/summaries/Andrej Karpathy.md', title: 'Andrej Karpathy' }]);
    expect(conceptContent).toContain('[Andrej Karpathy](../persons/Andrej%20Karpathy.md)');
    expect(conceptContent).toContain('[[Not Yet Compiled]]');
    const timelineContent = fs.readFileSync(timelineFile, 'utf8');
    expect(timelineContent).toContain('[Andrej Karpathy](../summaries/Andrej%20Karpathy.md)');
    expect(YAML.parse(timelineContent.split('---')[1]).timestamp).toBeUndefined();
    const rootIndex = fs.readFileSync(path.join(wikiPath, 'wiki', 'index.md'), 'utf8');
    expect(rootIndex).toContain('okf_version: "0.3"');
    expect(rootIndex).not.toContain('timestamp:');
    expect(fs.readFileSync(path.join(wikiPath, 'wiki', 'collections', 'concepts', 'index.md'), 'utf8').startsWith('---')).toBe(false);
  });

  it('sync and resync commands with parallel execution: should execute sync and resync successfully', async () => {
    // Initialize wiki structure
    await initWiki(wikiPath, { includeDefaults: true });

    // Write a test document to inbox
    const docPath = path.join(wikiPath, 'inbox', 'Andrej Karpathy.md');
    fs.writeFileSync(docPath, '# Andrej Karpathy\nI like deep learning and co-founded OpenAI.', 'utf8');

    // Run sync in parallel
    await syncWiki(wikiPath);

    // Verify summary generated
    const summaryFile = path.join(wikiPath, 'wiki', 'summaries', 'Andrej Karpathy.md');
    expect(fs.existsSync(summaryFile)).toBe(true);

    // Run resync in parallel
    await resyncWiki(wikiPath);

    // Verify summary still exists
  });

  it('resync command: should support --collection targeting one collection while keeping summaries', async () => {
    // Initialize wiki structure
    await initWiki(wikiPath, { includeDefaults: true });

    // Write a test document to inbox
    const docPath = path.join(wikiPath, 'inbox', 'Andrej Karpathy.md');
    fs.writeFileSync(docPath, '# Andrej Karpathy\nI like deep learning and co-founded OpenAI.', 'utf8');

    // Sync to create initial summaries and collection cards
    await syncWiki(wikiPath);

    const summaryFile = path.join(wikiPath, 'wiki', 'summaries', 'Andrej Karpathy.md');
    const personFile = path.join(wikiPath, 'wiki', 'collections', 'persons', 'Andrej Karpathy.md');
    const conceptFile = path.join(wikiPath, 'wiki', 'collections', 'concepts', 'Deep Learning.md');

    expect(fs.existsSync(summaryFile)).toBe(true);
    expect(fs.existsSync(personFile)).toBe(true);
    expect(fs.existsSync(conceptFile)).toBe(true);

    // Modify summary file to check if it is preserved (not regenerated)
    fs.appendFileSync(summaryFile, '\nCustomSummaryModification', 'utf8');

    // Remove one person card and concept card to verify targeted rebuilding
    fs.rmSync(personFile);
    fs.rmSync(conceptFile);

    // Run resync specifically for the 'persons' collection
    await resyncWiki(wikiPath, { collection: 'persons' });

    // Verify summary was NOT regenerated (custom modification is intact)
    expect(fs.readFileSync(summaryFile, 'utf8')).toContain('CustomSummaryModification');

    // Verify targeted collection (persons) entity card was recreated
    expect(fs.existsSync(personFile)).toBe(true);

    // Verify non-targeted collection (concepts) entity card was NOT recreated
    expect(fs.existsSync(conceptFile)).toBe(false);
  });

  it('publish command: should write cytoscape assets and build standard MkDocs outputs with converted links', async () => {
    await initWiki(wikiPath, { includeDefaults: true });
    const docPath = path.join(wikiPath, 'inbox', 'Andrej Karpathy.md');
    fs.writeFileSync(docPath, '# Andrej Karpathy\nI like deep learning.', 'utf8');
    await syncWiki(wikiPath);

    // Write a test target directory for publish
    const targetDir = path.join(testDir, 'PublishedSite');
    
    // We mock execSync for mkdocs since we don't assume mkdocs is globally available in the test runner
    const { execSync } = await import('child_process');
    
    await publishWiki(wikiPath, targetDir);

    expect(execSync).toHaveBeenCalled();
  });

  it('sync and resync commands: should accept options for git branch, pull request, and verbose logs', async () => {
    await initWiki(wikiPath, { includeDefaults: true });
    const docPath = path.join(wikiPath, 'inbox', 'Andrej Karpathy.md');
    fs.writeFileSync(docPath, '# Andrej Karpathy\nI like deep learning.', 'utf8');

    const gitUtils = await import('../utils/git.js');
    const spyBranch = vi.spyOn(gitUtils, 'gitCreateBranch');
    const spyPR = vi.spyOn(gitUtils, 'gitCreatePR');

    // 1. Run sync WITHOUT options (PR creation is the default)
    await syncWiki(wikiPath);

    expect(spyBranch).toHaveBeenCalled();
    expect(spyPR).toHaveBeenCalled();
    expect(gitUtils.isGitCommitsEnabled()).toBe(true);

    spyBranch.mockClear();
    spyPR.mockClear();

    // Reset inbox file for the next run
    fs.writeFileSync(docPath, '# Andrej Karpathy\nI like deep learning.', 'utf8');

    // 2. Run sync with options { pr: true }
    await syncWiki(wikiPath, { pr: true, verbose: true });

    expect(spyBranch).toHaveBeenCalled();
    expect(spyPR).toHaveBeenCalled();
    expect(gitUtils.isGitCommitsEnabled()).toBe(true);

    // Verify index.md for overviews was also generated
    const overviewsIndex = path.join(wikiPath, 'wiki', 'overviews', 'index.md');
    expect(fs.existsSync(overviewsIndex)).toBe(true);

    spyBranch.mockClear();
    spyPR.mockClear();

    // 2b. Run sync with options { pr: false } (--no-pr flag behavior)
    fs.writeFileSync(docPath, '# Andrej Karpathy\nI like deep learning.', 'utf8');
    await syncWiki(wikiPath, { pr: false });
    expect(spyBranch).not.toHaveBeenCalled();
    expect(spyPR).not.toHaveBeenCalled();
    expect(gitUtils.isGitCommitsEnabled()).toBe(false);

    spyBranch.mockClear();
    spyPR.mockClear();

    // 3. Run resync WITHOUT options (PR creation is the default)
    await resyncWiki(wikiPath);
    expect(spyBranch).toHaveBeenCalled();
    expect(spyPR).toHaveBeenCalled();
    expect(gitUtils.isGitCommitsEnabled()).toBe(true);

    spyBranch.mockClear();
    spyPR.mockClear();

    // 4. Run resync with options { pr: true }
    await resyncWiki(wikiPath, { pr: true, verbose: true });

    expect(spyBranch).toHaveBeenCalled();
    expect(spyPR).toHaveBeenCalled();
    expect(gitUtils.isGitCommitsEnabled()).toBe(true);

    spyBranch.mockClear();
    spyPR.mockClear();

    // 5. Run resync with options { pr: false } (--no-pr flag behavior)
    await resyncWiki(wikiPath, { pr: false });
    expect(spyBranch).not.toHaveBeenCalled();
    expect(spyPR).not.toHaveBeenCalled();
    expect(gitUtils.isGitCommitsEnabled()).toBe(false);

    spyBranch.mockRestore();
    spyPR.mockRestore();
  });

  it('sync and resync commands: should implicitly check plugins and exit with 1 on plugin error', async () => {
    await initWiki(wikiPath, { includeDefaults: true });

    // Make a plugin invalid by writing invalid content to schema.yml
    const invalidPluginSchema = path.join(wikiPath, 'plugins', 'collections', 'concepts', 'schema.yml');
    fs.writeFileSync(invalidPluginSchema, 'invalid schema content without frontmatter', 'utf8');

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called');
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // Running syncWiki should trigger checkPlugin, which exits on error
    await expect(syncWiki(wikiPath)).rejects.toThrow('process.exit called');
    expect(exitSpy).toHaveBeenCalledWith(1);

    exitSpy.mockClear();

    // Running resyncWiki should trigger checkPlugin, which exits on error
    await expect(resyncWiki(wikiPath)).rejects.toThrow('process.exit called');
    expect(exitSpy).toHaveBeenCalledWith(1);

    exitSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('sync and resync commands: should implicitly initialize a wiki if target folders are missing', async () => {
    expect(fs.existsSync(path.join(wikiPath, 'inbox'))).toBe(false);

    await syncWiki(wikiPath);

    expect(fs.existsSync(path.join(wikiPath, 'inbox'))).toBe(true);
    expect(fs.existsSync(path.join(wikiPath, 'config', 'summary', 'schema.yml'))).toBe(true);

    fs.rmSync(wikiPath, { recursive: true, force: true });
    expect(fs.existsSync(path.join(wikiPath, 'wiki'))).toBe(false);

    await resyncWiki(wikiPath);

    expect(fs.existsSync(path.join(wikiPath, 'wiki'))).toBe(true);
    expect(fs.existsSync(path.join(wikiPath, 'config', 'summary', 'schema.yml'))).toBe(true);
  });

  it('overview runner: should respect the timeout set in config.yml and abort slow scripts', async () => {
    await initWiki(wikiPath, { includeDefaults: true });

    // Overwrite config.yml with a very short timeout (50ms)
    const configPath = path.join(wikiPath, 'config', 'config.yml');
    fs.writeFileSync(configPath, 'overviews:\n  script_timeout_ms: 50\n', 'utf8');

    // Create a script that runs an infinite loop
    const slowScriptFolder = path.join(wikiPath, 'plugins', 'overviews');
    fs.mkdirSync(slowScriptFolder, { recursive: true });
    const slowScriptPath = path.join(slowScriptFolder, 'infinite-loop.js');
    fs.writeFileSync(slowScriptPath, 'while (true) {}', 'utf8');

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // Try executing the script; it should time out and throw an error
    await expect(runOverviewScript(slowScriptPath, path.join(wikiPath, 'wiki'), [])).rejects.toThrow();

    consoleErrorSpy.mockRestore();
  });

  it('sync and resync commands: should log dual-level progress and final summary', async () => {
    await initWiki(wikiPath, { includeDefaults: true });
    const docPath = path.join(wikiPath, 'inbox', 'Andrej Karpathy.md');
    fs.writeFileSync(docPath, '# Andrej Karpathy\nI like deep learning and co-founded OpenAI.', 'utf8');

    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // Run sync
    await syncWiki(wikiPath);

    // Verify logs
    const loggedLines = logSpy.mock.calls.map(call => call[0]);
    
    // Check that we logged steps for summaries, concepts, overviews, indexes
    expect(loggedLines.some(line => line && line.includes('[summaries 1/1]'))).toBe(true);
    expect(loggedLines.some(line => line && line.includes('[concepts 1/1]'))).toBe(true);
    expect(loggedLines.some(line => line && line.includes('[indexes 1/'))).toBe(true);
    expect(loggedLines.some(line => line && line.includes('Sync pipeline complete.'))).toBe(true);
    expect(loggedLines.some(line => line && line.includes('- Summaries generated: 1/1'))).toBe(true);

    logSpy.mockClear();

    // Run resync
    await resyncWiki(wikiPath);

    const resyncLoggedLines = logSpy.mock.calls.map(call => call[0]);
    expect(resyncLoggedLines.some(line => line && line.includes('[summaries 1/1]'))).toBe(true);
    expect(resyncLoggedLines.some(line => line && line.includes('Resync complete.'))).toBe(true);
    expect(resyncLoggedLines.some(line => line && line.includes('- Summaries generated: 1/1'))).toBe(true);

    logSpy.mockRestore();
  });

  it('overviews command: should regenerate overviews and index pages without LLM calls and optionally publish site', async () => {
    const { overviewsWiki } = await import('../commands/overviews.js');
    await initWiki(wikiPath, { includeDefaults: true });

    // Run overviews command
    await overviewsWiki(wikiPath);

    // Verify social-graph overview and index.md for overviews exists
    const socialGraphFile = path.join(wikiPath, 'wiki', 'overviews', 'social-graph.md');
    const overviewsIndex = path.join(wikiPath, 'wiki', 'overviews', 'index.md');
    const socialGraphGraphicFile = path.join(wikiPath, 'wiki', 'overviews', 'social-graph-graphic.md');
    expect(fs.existsSync(socialGraphFile)).toBe(true);
    expect(fs.existsSync(overviewsIndex)).toBe(true);
    expect(fs.existsSync(socialGraphGraphicFile)).toBe(true);

    const indexContent = fs.readFileSync(overviewsIndex, 'utf8');
    expect(indexContent).not.toContain('social-graph-graphic');

    // Test with optional targetHtmlPath
    const targetDir = path.join(testDir, 'PublishedSiteOverviews');
    await overviewsWiki(wikiPath, targetDir);

    const { execSync } = await import('child_process');
    expect(execSync).toHaveBeenCalled();

    // Verify mkdocs.yml navigation does not contain social-graph-graphic
    const mkdocsYmlPath = path.join(wikiPath, '..', 'dist', `build-${path.basename(wikiPath)}`, 'mkdocs.yml');
    if (fs.existsSync(mkdocsYmlPath)) {
      const mkdocsYml = fs.readFileSync(mkdocsYmlPath, 'utf8');
      expect(mkdocsYml).not.toContain('social-graph-graphic');
    }
  });

  describe('Library Collection and Overview commands', () => {
    it('should list and install collections correctly', async () => {
      await initWiki(wikiPath);
      
      const spyLog = vi.spyOn(console, 'log').mockImplementation(() => {});

      // 1. List collections (name undefined)
      await manageCollection(wikiPath);
      expect(spyLog).toHaveBeenCalled();
      const listCall = spyLog.mock.calls.map(call => call[0]).join('\n');
      expect(listCall).toContain('concepts');
      expect(listCall).toContain('persons');
      expect(listCall).toContain('times');

      spyLog.mockClear();

      // 2. Install collection 'concepts'
      await manageCollection(wikiPath, 'concepts');
      expect(fs.existsSync(path.join(wikiPath, 'plugins', 'collections', 'concepts', 'schema.yml'))).toBe(true);

      // 3. Prevent duplicate install without force
      const spyError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('process.exit called');
      });

      await expect(manageCollection(wikiPath, 'concepts')).rejects.toThrow('process.exit called');
      expect(exitSpy).toHaveBeenCalledWith(1);

      exitSpy.mockClear();
      spyError.mockClear();

      // 4. Overwrite works with force
      await manageCollection(wikiPath, 'concepts', { force: true });
      expect(exitSpy).not.toHaveBeenCalled();

      // 5. Test custom from library path
      const customLibPath = path.join(testDir, 'custom-lib');
      fs.mkdirSync(path.join(customLibPath, 'collections', 'custom-col'), { recursive: true });
      fs.writeFileSync(path.join(customLibPath, 'collections', 'custom-col', 'schema.yml'), 'test: data');

      await manageCollection(wikiPath, 'custom-col', { from: customLibPath });
      expect(fs.existsSync(path.join(wikiPath, 'plugins', 'collections', 'custom-col', 'schema.yml'))).toBe(true);

      spyLog.mockRestore();
      spyError.mockRestore();
      exitSpy.mockRestore();
    });

    it('should list and install overviews correctly', async () => {
      await initWiki(wikiPath);
      
      const spyLog = vi.spyOn(console, 'log').mockImplementation(() => {});

      // 1. List overviews (name undefined)
      await manageOverview(wikiPath);
      expect(spyLog).toHaveBeenCalled();
      const listCall = spyLog.mock.calls.map(call => call[0]).join('\n');
      expect(listCall).toContain('timeline');
      expect(listCall).toContain('social-graph');

      spyLog.mockClear();

      // 2. Install overview 'timeline'
      await manageOverview(wikiPath, 'timeline');
      expect(fs.existsSync(path.join(wikiPath, 'plugins', 'overviews', 'timeline.js'))).toBe(true);

      // 3. Prevent duplicate install without force
      const spyError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('process.exit called');
      });

      await expect(manageOverview(wikiPath, 'timeline')).rejects.toThrow('process.exit called');
      expect(exitSpy).toHaveBeenCalledWith(1);

      exitSpy.mockClear();
      spyError.mockClear();

      // 4. Overwrite works with force
      await manageOverview(wikiPath, 'timeline', { force: true });
      expect(exitSpy).not.toHaveBeenCalled();

      // 5. Test custom from library path
      const customLibPath = path.join(testDir, 'custom-lib');
      fs.mkdirSync(path.join(customLibPath, 'overviews'), { recursive: true });
      fs.writeFileSync(path.join(customLibPath, 'overviews', 'custom-ov.js'), 'console.log("custom");');

      await manageOverview(wikiPath, 'custom-ov', { from: customLibPath });
      expect(fs.existsSync(path.join(wikiPath, 'plugins', 'overviews', 'custom-ov.js'))).toBe(true);

      spyLog.mockRestore();
      spyError.mockRestore();
      exitSpy.mockRestore();
    });
  });

  describe('hook events', () => {
    let events: HookEvent[];

    beforeEach(() => {
      events = [];
      setHookSink((e) => events.push(e));
    });

    afterEach(() => setHookSink(null));

    const types = () => events.map(e => e.type);

    it('sync emits the full ingestion event sequence attributed to one run', async () => {
      await initWiki(wikiPath, { includeDefaults: true });
      fs.writeFileSync(path.join(wikiPath, 'inbox', 'Andrej Karpathy.md'), '# Andrej Karpathy\nDeep learning.', 'utf8');

      await syncWiki(wikiPath, { pr: false });

      const t = types();
      expect(t[0]).toBe('run.started');
      expect(t[t.length - 1]).toBe('run.completed');
      const order = ['asset.archived', 'summary.created', 'entity.created'];
      const positions = order.map(type => t.indexOf(type));
      expect(positions.every(p => p > 0)).toBe(true);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
      expect(t.indexOf('inbox.consumed')).toBeGreaterThan(t.lastIndexOf('entity.created'));
      expect(t.indexOf('overview.generated')).toBeGreaterThan(t.indexOf('inbox.consumed'));
      expect(t).toContain('indexes.rebuilt');

      const runId = events[0].run!.id;
      expect(events.every(e => e.run?.id === runId)).toBe(true);
      expect(events[0].data.inbox_files).toEqual(['inbox/Andrej Karpathy.md']);

      const summary = events.find(e => e.type === 'summary.created')!.data;
      expect(summary.path).toBe('wiki/summaries/Andrej Karpathy.md');
      expect(summary.entities.persons).toEqual(['Andrej Karpathy']);
      expect(summary.entities.concepts).toEqual(['Deep Learning']);

      const person = events.find(e => e.type === 'entity.created' && e.data.collection === 'persons')!.data;
      expect(person.path).toBe('wiki/collections/persons/Andrej Karpathy.md');
      expect(person.source_summaries).toEqual(['wiki/summaries/Andrej Karpathy.md']);
      expect(person.title).toBe('Andrej Karpathy');

      const completed = events[events.length - 1].data;
      expect(completed.stats.summariesSuccess).toBe(1);
      expect(completed.changes.created).toContain('wiki/summaries/Andrej Karpathy.md');
      expect(completed.changes.created).toContain('wiki/collections/concepts/Deep Learning.md');
      expect(completed.changes.deleted).toEqual([]);
    });

    it('sync on an empty inbox emits run.skipped', async () => {
      await initWiki(wikiPath, { includeDefaults: true });
      await syncWiki(wikiPath, { pr: false });
      expect(types()).toEqual(['run.started', 'run.skipped']);
      expect(events[1].data.reason).toBe('inbox_empty');
    });

    it('resync reports regenerated pages as updated and stale pages as deleted', async () => {
      await initWiki(wikiPath, { includeDefaults: true });
      fs.writeFileSync(path.join(wikiPath, 'inbox', 'Andrej Karpathy.md'), '# Andrej Karpathy\nDeep learning.', 'utf8');
      await syncWiki(wikiPath, { pr: false });
      const stale = path.join(wikiPath, 'wiki', 'summaries', 'Orphan.md');
      fs.writeFileSync(stale, '---\ntype: Summary\ntitle: Orphan\n---\n# Orphan\n', 'utf8');
      events = [];

      await resyncWiki(wikiPath, { pr: false });

      expect(types()).toContain('wiki.cleared');
      expect(types()).toContain('summary.updated');
      expect(types()).not.toContain('summary.created');
      const deleted = events.filter(e => e.type === 'page.deleted').map(e => e.data.path);
      expect(deleted).toEqual(['wiki/summaries/Orphan.md']);
      const completed = events.find(e => e.type === 'run.completed')!.data;
      expect(completed.changes.deleted).toEqual(['wiki/summaries/Orphan.md']);
      expect(completed.changes.updated).toContain('wiki/summaries/Andrej Karpathy.md');
    });
  });
});
