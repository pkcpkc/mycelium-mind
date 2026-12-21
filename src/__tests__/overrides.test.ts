import YAML from 'yaml';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import * as fs from 'fs';
import { fileURLToPath } from 'url';
import { initWiki } from '../commands/init.js';
import { resyncWiki } from '../commands/resync.js';
import { overridesWiki } from '../commands/overrides.js';
import { callAgenticModel } from '../utils/openai-api.js';
import { setHookSink, HookEvent } from '../core/hooks.js';

function captureEvents(): HookEvent[] {
  const events: HookEvent[] = [];
  setHookSink((e) => events.push(e));
  return events;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TEST_ROOT = path.resolve(__dirname, '..', '..', 'temp-overrides-tests-vaults');

let mockDiffOutput = 'wiki/summaries/Andrej Karpathy.md\0';
let mockStatusOutput = '';

let mockFileDiff = 'diff --git a/wiki/summaries/Andrej Karpathy.md b/wiki/summaries/Andrej Karpathy.md\n--- a/wiki/summaries/Andrej Karpathy.md\n+++ b/wiki/summaries/Andrej Karpathy.md\n@@ -3,1 +3,2 @@\n-title: Andrej Karpathy\n+title: Andrej Karpathy Edited\n';

vi.mock('child_process', () => {
  return {
    execSync: vi.fn(() => Buffer.from('')),
    execFileSync: vi.fn((cmd: string, args: string[] = []) => {
      const joined = args.join(' ');
      if (joined === 'diff HEAD --name-only -z -- wiki') {
        return Buffer.from(mockDiffOutput);
      }
      if (joined === 'diff HEAD -- wiki/summaries/Andrej Karpathy.md') {
        return Buffer.from(mockFileDiff);
      }
      if (joined === 'show HEAD:wiki/summaries/Andrej Karpathy.md') {
        return Buffer.from(`---
type: "Summary"
title: "Andrej Karpathy"
person: ["Andrej Karpathy"]
---
# Andrej Karpathy
Pioneering AI engineer.
`);
      }
      if (joined === 'ls-files --others --exclude-standard -z -- wiki') {
        return Buffer.from(mockStatusOutput);
      }
      return Buffer.from('');
    })
  };
});

vi.mock('../utils/openai-api.js', () => ({
  preflightModelCheck: vi.fn(() => Promise.resolve()),
  callAgenticModel: vi.fn((messages: any[]) => {
    const userMsg = messages[messages.length - 1].content;
    const systemMsg = messages[0]?.content || '';

    if (userMsg.includes('logically apply the changes from the git diff')) {
      return Promise.resolve(`---
type: "Summary"
title: "Andrej Karpathy Edited"
person: ["Andrej Karpathy"]
---
# Andrej Karpathy
Pioneering AI engineer (edited).
`);
    } else if (userMsg.includes('Wiki Person Prompt')) {
      return Promise.resolve(`---
type: "Person"
title: "Andrej Karpathy"
description: "Pioneering AI engineer and educator."
status: "stable"
generated:
  by: "agentic-compiler"
  at: "2026-06-24T10:38:00Z"
---
# Andrej Karpathy
AI researcher and educator.
`);
    } else if (systemMsg.includes('Base Summary Extraction Prompt')) {
      return Promise.resolve(`---
type: "Summary"
title: "Andrej Karpathy"
person: ["Andrej Karpathy"]
---
# Andrej Karpathy
Pioneering AI engineer.
`);
    }
    return Promise.resolve('# Mocked Content');
  })
}));

describe('Wiki Overrides and Chronological Replay Tests', () => {
  const wikiPath = path.join(TEST_ROOT, 'TestWiki');

  beforeEach(() => {
    fs.mkdirSync(TEST_ROOT, { recursive: true });
    mockDiffOutput = 'wiki/summaries/Andrej Karpathy.md\0';
    mockStatusOutput = '';
  });

  afterEach(() => {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
    vi.clearAllMocks();
    setHookSink(null);
  });

  it('should identify manual edits, write overrides.json, and recreate the document via LLM', async () => {
    // 1. Initialize wiki with collections persons
    await initWiki(wikiPath, { includeDefaults: true });

    // Ensure the summary file directory exists
    const summariesDir = path.join(wikiPath, 'wiki', 'summaries');
    fs.mkdirSync(summariesDir, { recursive: true });

    // Write original summary file
    const summaryFile = path.join(summariesDir, 'Andrej Karpathy.md');
    fs.writeFileSync(summaryFile, `---
type: "Summary"
title: "Andrej Karpathy"
person: ["Andrej Karpathy"]
---
# Andrej Karpathy
Pioneering AI engineer.
`, 'utf8');

    // Run overrides
    const events = captureEvents();
    await overridesWiki(wikiPath);

    const detected = events.find(e => e.type === 'override.detected')!;
    expect(detected.data.files).toEqual(['wiki/summaries/Andrej Karpathy.md']);
    const applied = events.find(e => e.type === 'override.applied')!;
    expect(applied.data.path).toBe('wiki/summaries/Andrej Karpathy.md');
    expect(applied.data.additions).toBeGreaterThan(0);
    expect(applied.data.replay).toBe(false);
    expect(applied.data.snapshot).toMatch(/^wiki\/assets\/overrides\/\d{8}-\d{6}\/overrides\.json$/);
    const completed = events.find(e => e.type === 'run.completed')!;
    expect(completed.data.applied).toBe(1);
    expect(completed.data.changes.updated).toContain('wiki/summaries/Andrej Karpathy.md');

    // 2. Verify overrides JSON was written to assets/overrides/YYYYMMDD-HHMMSS
    const overridesAssetsDir = path.join(wikiPath, 'wiki', 'assets', 'overrides');
    expect(fs.existsSync(overridesAssetsDir)).toBe(true);

    const timestamps = fs.readdirSync(overridesAssetsDir);
    expect(timestamps.length).toBe(1);
    expect(/^\d{8}-\d{6}$/.test(timestamps[0])).toBe(true);

    const jsonPath = path.join(overridesAssetsDir, timestamps[0], 'overrides.json');
    expect(fs.existsSync(jsonPath)).toBe(true);

    const content = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    expect(content[0].file).toBe('wiki/summaries/Andrej Karpathy.md');
    expect(content[0].diff).toContain('title: Andrej Karpathy Edited');

    // 3. Verify the document was recreated via LLM
    const recreatedContent = fs.readFileSync(summaryFile, 'utf8');
    expect(recreatedContent).toContain('title: "Andrej Karpathy Edited"');
    expect(recreatedContent).toContain('Pioneering AI engineer (edited).');

    // 4. OKF v0.3: the entity card recompiled from the override records the edited summary as a source
    const personFile = path.join(wikiPath, 'wiki', 'collections', 'persons', 'Andrej Karpathy.md');
    const personFm = YAML.parse(fs.readFileSync(personFile, 'utf8').split('---')[1]);
    expect(personFm.sources).toEqual([{ resource: '/summaries/Andrej Karpathy.md', title: 'Andrej Karpathy' }]);
    expect(personFm.generated.by).toMatch(/^mycelium-mind\//);
    expect(personFm.generated.at).not.toBe('2026-06-24T10:38:00Z');
  });

  it('should not overwrite a file edited again while the LLM was re-creating it', async () => {
    await initWiki(wikiPath, { includeDefaults: true });
    const summaryFile = path.join(wikiPath, 'wiki', 'summaries', 'Andrej Karpathy.md');
    fs.mkdirSync(path.dirname(summaryFile), { recursive: true });
    fs.writeFileSync(summaryFile, '# Andrej Karpathy\nfirst edit\n', 'utf8');

    vi.mocked(callAgenticModel).mockImplementationOnce(async () => {
      // The user keeps typing while the model call is in flight
      fs.writeFileSync(summaryFile, '# Andrej Karpathy\nsecond edit\n', 'utf8');
      return '---\ntype: Summary\n---\n# Andrej Karpathy\nLLM result\n';
    });
    const warnSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const events = captureEvents();
    await overridesWiki(wikiPath);
    expect(events.find(e => e.type === 'override.skipped')?.data.reason).toBe('changed_during_recreate');

    expect(fs.readFileSync(summaryFile, 'utf8')).toBe('# Andrej Karpathy\nsecond edit\n');
    expect(warnSpy.mock.calls.flat().join('\n')).toContain('changed while being re-created');
    // Skipped attempts must not be recorded for replay
    expect(fs.existsSync(path.join(wikiPath, 'wiki', 'assets', 'overrides'))).toBe(false);
    warnSpy.mockRestore();
  });

  it('keeps the sources of the edited page, also if the model drops them', async () => {
    await initWiki(wikiPath, { includeDefaults: true });
    const summaryFile = path.join(wikiPath, 'wiki', 'summaries', 'Andrej Karpathy.md');
    fs.mkdirSync(path.dirname(summaryFile), { recursive: true });
    const sources = [{ resource: '/assets/20260101-000000/processed/a.pdf', title: 'a.pdf' }];
    const assets = ['wiki/assets/20260101-000000/processed/a.pdf'];
    fs.writeFileSync(summaryFile, `---\n${YAML.stringify({ type: 'Summary', title: 'Andrej Karpathy', sources, assets })}---\n# Edited\n`);

    await overridesWiki(wikiPath);

    expect(YAML.parse(fs.readFileSync(summaryFile, 'utf8').split('---')[1])).toMatchObject({ title: 'Andrej Karpathy Edited', sources, assets });
    const overridesDir = path.join(wikiPath, 'wiki', 'assets', 'overrides');
    const [saved] = JSON.parse(fs.readFileSync(path.join(overridesDir, fs.readdirSync(overridesDir)[0], 'overrides.json'), 'utf8'));
    expect(saved.sources).toEqual({ added: sources, removed: [] });
  });

  it('should not write an overrides snapshot when re-creation fails', async () => {
    await initWiki(wikiPath, { includeDefaults: true });
    const summaryFile = path.join(wikiPath, 'wiki', 'summaries', 'Andrej Karpathy.md');
    fs.mkdirSync(path.dirname(summaryFile), { recursive: true });
    fs.writeFileSync(summaryFile, '# Andrej Karpathy\nedit\n', 'utf8');

    vi.mocked(callAgenticModel).mockRejectedValueOnce(new Error('Connection error.'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const events = captureEvents();
    await overridesWiki(wikiPath);
    expect(events.find(e => e.type === 'override.skipped')?.data.reason).toBe('llm_failed');

    expect(fs.readFileSync(summaryFile, 'utf8')).toBe('# Andrej Karpathy\nedit\n');
    expect(fs.existsSync(path.join(wikiPath, 'wiki', 'assets', 'overrides'))).toBe(false);
    errorSpy.mockRestore();
  });

  it('should replay overrides progressively during resyncWiki', async () => {
    await initWiki(wikiPath, { includeDefaults: true });

    // Set up a standard daily ingestion folder
    const ingestionDir = path.join(wikiPath, 'wiki', 'assets', '20260705-120000');
    const processedDir = path.join(ingestionDir, 'processed');
    fs.mkdirSync(processedDir, { recursive: true });
    fs.writeFileSync(path.join(processedDir, 'Andrej Karpathy.md'), '# Andrej Karpathy\nPioneering AI engineer.', 'utf8');

    // Set up an overrides folder
    const overridesDir = path.join(wikiPath, 'wiki', 'assets', 'overrides', '20260705-123000');
    fs.mkdirSync(overridesDir, { recursive: true });
    fs.writeFileSync(path.join(overridesDir, 'overrides.json'), JSON.stringify([
      {
        file: 'wiki/summaries/Andrej Karpathy.md',
        diff: 'diff --git a/wiki/summaries/Andrej Karpathy.md b/wiki/summaries/Andrej Karpathy.md\n--- a/wiki/summaries/Andrej Karpathy.md\n+++ b/wiki/summaries/Andrej Karpathy.md\n@@ -3,1 +3,2 @@\n-title: Andrej Karpathy\n+title: Andrej Karpathy Edited\n'
      }
    ]), 'utf8');

    // Run resync
    await resyncWiki(wikiPath);

    // Verify summary is recreated and the override was re-applied
    const summaryFile = path.join(wikiPath, 'wiki', 'summaries', 'Andrej Karpathy.md');
    expect(fs.existsSync(summaryFile)).toBe(true);

    const finalSummaryContent = fs.readFileSync(summaryFile, 'utf8');
    expect(finalSummaryContent).toContain('title: "Andrej Karpathy Edited"');
    expect(finalSummaryContent).toContain('Pioneering AI engineer (edited).');
  });

  it('should print a notice if there are no modified files but untracked files are present', async () => {
    await initWiki(wikiPath, { includeDefaults: true });
    mockDiffOutput = '';
    mockStatusOutput = 'wiki/summaries/Untracked_File.md\0';

    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await overridesWiki(wikiPath);

    const loggedOutput = logSpy.mock.calls.map(call => call[0] || '').join('\n');
    expect(loggedOutput).toContain('No modified markdown files found in the wiki folder.');
    expect(loggedOutput).toContain('You have untracked markdown files in the wiki directory.');
    expect(loggedOutput).toContain('git add wiki/');

    logSpy.mockRestore();
  });
});
