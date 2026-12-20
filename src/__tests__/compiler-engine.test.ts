import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseFrontmatterFromString } from '../utils/fs-utils.js';
import {
  parseSchemaProperties,
  deduplicateEntityTasks,
  EntityCompileTask,
  filterCompanionFiles,
  sanitizeYamlString,
  repairFrontmatterWithLLM,
  splitModelPage,
  synthesizeSummary,
  compileEntityCard
} from '../core/compiler-engine.js';
import { loadIngestionSettings } from '../utils/config.js';
import { extractArchivedAsset } from '../core/asset-extractor.js';
import { callAgenticModel } from '../utils/openai-api.js';

vi.mock('../utils/openai-api.js', () => ({
  callAgenticModel: vi.fn(),
  isNonRecoverableError: vi.fn(() => false),
}));

describe('Compiler Engine Unit Tests', () => {
  it('should strip $meta and extract clean YAML properties schema', () => {
    const rawSchema = `
$meta:
  type: Schema
  title: Test Schema
  description: A test schema

name: string # String | Required | The entity name
age: integer # Integer | Optional | The entity age
tags:
  - string # Array | Optional | List of tags
`;

    const clean = parseSchemaProperties(rawSchema);
    expect(clean).not.toContain('$meta');
    expect(clean).toContain('name: string');
    expect(clean).toContain('age: integer');
  });

  it('should gracefully handle empty or malformed YAML', () => {
    expect(parseSchemaProperties('')).toBe('');
  });

  it('should deduplicate entities across multiple summaries', () => {
    const tasks: EntityCompileTask[] = [
      { schemaName: 'concepts', entityName: 'Artificial Intelligence', summaryContent: 'Content 1', summaryPath: '/wiki/summaries/doc1.md' },
      { schemaName: 'concepts', entityName: 'artificial intelligence', summaryContent: 'Content 2', summaryPath: '/wiki/summaries/doc2.md' },
      { schemaName: 'persons', entityName: 'Paul Hackenberger', summaryContent: 'Content 3', summaryPath: '/wiki/summaries/doc1.md' },
      { schemaName: 'concepts', entityName: 'Artificial Intelligence', summaryContent: 'Content 1', summaryPath: '/wiki/summaries/doc1.md' }, // Duplicate from doc1
    ];

    const grouped = deduplicateEntityTasks(tasks);
    expect(grouped.length).toBe(2);

    const aiGroup = grouped.find(g => g.schemaName === 'concepts');
    expect(aiGroup).toBeDefined();
    expect(aiGroup?.sources.length).toBe(2);
    expect(aiGroup?.sources[0].summaryTitle).toBe('doc1');
    expect(aiGroup?.sources[1].summaryTitle).toBe('doc2');

    const paulGroup = grouped.find(g => g.schemaName === 'persons');
    expect(paulGroup).toBeDefined();
    expect(paulGroup?.sources.length).toBe(1);
  });

  it('should collect all unique sources for an entity', () => {
    const tasks: EntityCompileTask[] = Array.from({ length: 12 }, (_, i) => ({
      schemaName: 'concepts',
      entityName: 'Cloud Computing',
      summaryContent: `Content ${i + 1}`,
      summaryPath: `/wiki/summaries/doc_${i + 1}.md`
    }));

    const grouped = deduplicateEntityTasks(tasks);
    expect(grouped.length).toBe(1);
    expect(grouped[0].sources.length).toBe(12);
  });

  it('should pair companion markdown files with binary assets in filterCompanionFiles', () => {
    const fileList = [
      'paper.pdf',
      'paper.md', // companion to paper.pdf
      'photo.PNG',
      'photo.md', // companion to photo.PNG
      'notes.md', // standalone markdown
      'data.txt',
    ];

    const { filesToProcess, mdFiles } = filterCompanionFiles(fileList);
    expect(filesToProcess).toEqual(['paper.pdf', 'photo.PNG', 'notes.md', 'data.txt']);
    expect(mdFiles).toEqual(['paper.md', 'photo.md', 'notes.md']);
  });

  it('should parse ingestion configuration with fallbacks in loadIngestionSettings', () => {
    const tempDir = path.join(process.cwd(), 'temp-config-test');
    const configDir = path.join(tempDir, 'config');
    fs.mkdirSync(configDir, { recursive: true });

    // 1. Default fallback when no config.yml exists
    const defaultSettings = loadIngestionSettings(tempDir);
    expect(defaultSettings.concurrency).toBe(4);
    expect(defaultSettings.inboxChunkSize).toBe(10);
    expect(defaultSettings.maxSummariesPerEntity).toBe(5);
    expect(defaultSettings.maxEntityWords).toBe(0);

    // 2. Custom values from config.yml
    fs.writeFileSync(
      path.join(configDir, 'config.yml'),
      'ingestion:\n  concurrency: 6\n  inbox_chunk_size: 15\n  max_summaries_per_entity: 8\n  max_entity_words: 2500\n',
      'utf8'
    );
    const customSettings = loadIngestionSettings(tempDir);
    expect(customSettings.concurrency).toBe(6);
    expect(customSettings.inboxChunkSize).toBe(15);
    expect(customSettings.maxSummariesPerEntity).toBe(8);
    expect(customSettings.maxEntityWords).toBe(2500);

    // 3. parallelPromptExecution: false overrides concurrency to 1
    fs.writeFileSync(
      path.join(configDir, 'config.yml'),
      'parallelPromptExecution: false\n',
      'utf8'
    );
    const serialSettings = loadIngestionSettings(tempDir);
    expect(serialSettings.concurrency).toBe(1);

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('should extract archived assets cleanly during resync', () => {
    const tempDir = path.join(process.cwd(), 'temp-archived-asset-test');
    const processedDir = path.join(tempDir, 'processed');
    const sourcesDir = path.join(tempDir, 'sources');
    fs.mkdirSync(processedDir, { recursive: true });
    fs.mkdirSync(sourcesDir, { recursive: true });

    // Write mock asset files
    fs.writeFileSync(path.join(processedDir, 'document.pdf'), 'PDF bytes', 'utf8');
    fs.writeFileSync(path.join(sourcesDir, 'document_transcription.txt'), 'Transcribed PDF text', 'utf8');
    fs.writeFileSync(path.join(processedDir, 'document.md'), 'Companion note metadata', 'utf8');

    const result = extractArchivedAsset(
      'document.pdf',
      { processedPath: processedDir, sourcesPath: sourcesDir, dateFolder: '20260820-120000' },
      ['document.md']
    );

    expect(result.rawText).toBe('Transcribed PDF text');
    expect(result.companionMetadata).toBe('Companion note metadata');
    expect(result.referencedAssets).toContain('wiki/assets/20260820-120000/processed/document.pdf');
    expect(result.referencedAssets).toContain('wiki/assets/20260820-120000/sources/document_transcription.txt');
    expect(result.referencedAssets).toContain('wiki/assets/20260820-120000/processed/document.md');

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('Frontmatter Sanitization & LLM Repair', () => {
    it('should sanitize YAML string removing code fences and delimiters', () => {
      const raw = '```yaml\n---\ntitle: Test\nstatus: active\n---\n```';
      const clean = sanitizeYamlString(raw);
      expect(clean).toBe('title: Test\nstatus: active');
    });

    it('should successfully repair malformed frontmatter via LLM', async () => {
      const brokenYaml = `
findings:
  - "Constitutional Court declaring tax court reforms as adequate progress"
  "Magistrate recruitment continuing at a good pace"
`;
      const repairedYaml = `
findings:
  - "Constitutional Court declaring tax court reforms as adequate progress"
  - "Magistrate recruitment continuing at a good pace"
`;

      vi.mocked(callAgenticModel).mockResolvedValueOnce(repairedYaml);

      const parsed = await repairFrontmatterWithLLM(brokenYaml, 'All mapping items must start at the same column');
      expect(parsed).toBeDefined();
      expect(parsed!.findings).toHaveLength(2);
      expect(parsed!.findings[0]).toBe('Constitutional Court declaring tax court reforms as adequate progress');
      expect(parsed!.findings[1]).toBe('Magistrate recruitment continuing at a good pace');
      expect(callAgenticModel).toHaveBeenCalledTimes(1);
    });

    it('returns null if LLM repair fails all attempts', async () => {
      vi.mocked(callAgenticModel).mockResolvedValue('still: [invalid');

      const parsed = await repairFrontmatterWithLLM('broken', 'syntax error', 2);
      expect(parsed).toBeNull();
    });

    it('sends the failed answer together with its own error on the second attempt', async () => {
      vi.mocked(callAgenticModel).mockReset()
        .mockResolvedValueOnce('tags: [second')
        .mockResolvedValueOnce('tags: [ok]');
      expect(await repairFrontmatterWithLLM('tags: [first', 'first error')).toEqual({ tags: ['ok'] });
      const prompt = vi.mocked(callAgenticModel).mock.calls[1][0].at(-1)!.content;
      expect(prompt).toContain('tags: [second');
      expect(prompt).not.toContain('tags: [first');
      expect(prompt).not.toContain('first error');
    });

    it('fixes unescaped quotes in a summary without another model call, and keeps text before the heading', async () => {
      vi.mocked(callAgenticModel).mockReset().mockResolvedValueOnce(
        '---\ntitle: T\nfindings:\n  - "Die Formulierung „wörtlich" ist unzureichend"\n---\nIntro text.\n\n# T\nBody'
      );
      const result = await synthesizeSummary('raw', undefined, 'base', 'prompt', []);
      expect(callAgenticModel).toHaveBeenCalledTimes(1);
      expect((result.frontmatter as any).findings).toEqual(['Die Formulierung „wörtlich" ist unzureichend']);
      expect(result.bodyContent).toBe('Intro text.\n\n# T\nBody');
      expect(result.frontmatterRepaired).toBe(false);
    });

    it('generates the frontmatter again from the page text if it cannot be repaired', async () => {
      vi.mocked(callAgenticModel).mockReset()
        .mockResolvedValueOnce('---\ntags: [x\n---\n# T\nBody')
        .mockResolvedValueOnce('tags: [x')
        .mockResolvedValueOnce('tags: [x')
        .mockResolvedValueOnce('title: T\ntags: [new]');
      const result = await synthesizeSummary('raw', undefined, 'base', 'the prompt', []);
      expect(result.frontmatter.tags).toEqual(['new']);
      expect(result.bodyContent).toBe('# T\nBody');
      const last = vi.mocked(callAgenticModel).mock.calls[3][0].at(-1)!.content;
      expect(last).toContain('the prompt');
      expect(last).toContain('# T\nBody');
    });

    it('fails after a fixed number of model calls instead of returning a summary without metadata', async () => {
      vi.mocked(callAgenticModel).mockReset().mockResolvedValue('---\ntags: [x\n---\n# T\nBody');
      await expect(synthesizeSummary('raw', undefined, 'base', 'prompt', [])).rejects.toThrow('could not be generated again');
      expect(callAgenticModel).toHaveBeenCalledTimes(4);
    });

    it('splits pages with a missing delimiter or an introduction', () => {
      expect(splitModelPage('---\na: 1\n# T\nx\n\n---\ny')).toEqual({ yaml: '---\na: 1', body: '# T\nx\n\n---\ny' });
      expect(splitModelPage('Here it is:\n---\na: 1\n---\n# T')).toEqual({ yaml: 'a: 1', body: '# T' });
      expect(splitModelPage('Some text.\n# T\nx')).toEqual({ yaml: null, body: 'Some text.\n# T\nx' });
    });

    it('should self-heal in synthesizeSummary when LLM initially produces invalid YAML frontmatter', async () => {
      // First LLM call: generates full summary with broken frontmatter (missing list dash bullet)
      const brokenSummaryResponse = `---
title: "2025 Rule of Law Report Hungary"
findings:
  - "Constitutional Court declaring tax court reforms as adequate progress"
  "Magistrate recruitment continuing at a good pace with 578 new ordinary judges"
---
# 2025 Rule of Law Report Hungary

The European Commission published its annual Rule of Law report.`;

      // Second LLM call: repairFrontmatterWithLLM generates fixed YAML
      const repairedYamlResponse = "```yaml\n" +
        'title: "2025 Rule of Law Report Hungary"\n' +
        'findings:\n' +
        '  - "Constitutional Court declaring tax court reforms as adequate progress"\n' +
        '  - "Magistrate recruitment continuing at a good pace with 578 new ordinary judges"\n' +
        "```";

      vi.mocked(callAgenticModel)
        .mockResolvedValueOnce(brokenSummaryResponse)
        .mockResolvedValueOnce(repairedYamlResponse);

      const result = await synthesizeSummary(
        'Raw source text of Hungary report',
        undefined,
        '2025 Rule of Law Report Hungary',
        'Summarize this document with schema',
        ['wiki/assets/20260705-000000/sources/EU Commission (2025) 2025 Rule of Law Report Hungary.md']
      );

      expect(result.frontmatter.title).toBe('2025 Rule of Law Report Hungary');
      expect(result.frontmatter.type).toBe('Summary');
      expect((result.frontmatter as any).findings).toHaveLength(2);
      expect((result.frontmatter as any).findings[1]).toBe('Magistrate recruitment continuing at a good pace with 578 new ordinary judges');
      expect(result.bodyContent).toContain('# 2025 Rule of Law Report Hungary');
      expect(result.fullMarkdown).toContain('Magistrate recruitment continuing at a good pace');
    });
  });
});

describe('compileEntityCard', () => {
  let vault: string;
  const cardPath = () => path.join(vault, 'wiki', 'collections', 'concepts', 'X.md');
  const writeCard = (text: string) => {
    fs.mkdirSync(path.dirname(cardPath()), { recursive: true });
    fs.writeFileSync(cardPath(), text, 'utf8');
  };
  const summary = (n: string) => ({
    summaryTitle: n,
    summaryPath: path.join(vault, 'wiki', 'summaries', `${n}.md`),
    summaryContent: `---\ntitle: ${n}\nsources:\n  - resource: /assets/${n}.pdf\nassets:\n  - wiki/assets/${n}.pdf\n---\nText of ${n}`,
  });
  const compile = (names: string[], extra = {}) => compileEntityCard({
    absoluteWikiRoot: vault, schemaName: 'concepts', entityName: 'X', sources: names.map(summary), maxSummariesPerBatch: 1,
    template: { promptTemplate: '$EXISTING_CONTENT\n$SUMMARY_CONTENT', schemaProperties: '' }, ...extra,
  });
  const prompts = () => vi.mocked(callAgenticModel).mock.calls.map(([messages]) => messages.at(-1)!.content);
  const resources = () => parseFrontmatterFromString(fs.readFileSync(cardPath(), 'utf8')).sources?.map((s: any) => s.resource);

  beforeEach(() => {
    vault = fs.mkdtempSync(path.join(os.tmpdir(), 'card-'));
    vi.mocked(callAgenticModel).mockReset().mockResolvedValue('---\ntype: Concept\n---\n# X');
  });
  afterEach(() => fs.rmSync(vault, { recursive: true, force: true }));

  it('keeps the source list itself instead of sending it to the model', async () => {
    writeCard('---\ntype: Concept\nsources:\n  - resource: /summaries/old.md\n    title: old\n---\n# X\nOld text');
    await compile(['a', 'b']);
    expect(prompts()).toHaveLength(2);
    expect(prompts()[0]).toContain('Old text');
    expect(prompts()[0]).toContain('Text of a');
    for (const prompt of prompts()) expect(prompt).not.toMatch(/resource:|wiki\/assets/);
    expect(resources()).toEqual(['/summaries/old.md', '/summaries/a.md', '/summaries/b.md']);
  });

  it('keeps the sources of a card whose frontmatter is invalid', async () => {
    writeCard('---\ntags:\n  - a\nfoo: [unclosed\nsources:\n  - resource: /summaries/old.md\n    title: old\n---\n# X');
    await compile(['a']);
    expect(resources()).toEqual(['/summaries/old.md', '/summaries/a.md']);
  });

  it('repairs invalid frontmatter of a compiled card', async () => {
    vi.mocked(callAgenticModel).mockReset()
      .mockResolvedValueOnce('---\ntype: Concept\ntags: [unclosed\n---\n# X\nBody')
      .mockResolvedValueOnce('type: Concept\ntags: [closed]');
    await compile(['a']);
    const text = fs.readFileSync(cardPath(), 'utf8');
    expect(parseFrontmatterFromString(text).tags).toEqual(['closed']);
    expect(text).toContain('Body');
    expect(resources()).toEqual(['/summaries/a.md']);
  });

  it('keeps the old card if the frontmatter cannot be recovered', async () => {
    const old = '---\ntype: Concept\ntags: [a]\n---\n# X\nOld';
    writeCard(old);
    vi.mocked(callAgenticModel).mockReset().mockResolvedValue('---\ntags: [x\n---\n# X\nNew');
    await expect(compile(['a'])).rejects.toMatchObject({ remainingSources: [{ summaryTitle: 'a' }] });
    expect(fs.readFileSync(cardPath(), 'utf8')).toBe(old);
  });

  it('asks for a condensed card after a cut-off answer', async () => {
    vi.mocked(callAgenticModel).mockReset()
      .mockRejectedValueOnce(Object.assign(new Error('cut off'), { truncated: true, words: 1000 }))
      .mockResolvedValueOnce('---\ntype: Concept\n---\n# X');
    await compile(['a']);
    expect(prompts()).toHaveLength(2);
    expect(prompts()[0]).not.toContain('Length Limit');
    expect(prompts()[1]).toContain('below 700 words');
    expect(vi.mocked(callAgenticModel).mock.calls[0][1]).toEqual({ retryTruncated: false });
  });

  it('asks for a shorter text only when a card gets near the word target', async () => {
    const card = (words: number) => writeCard(`---\ntype: Concept\n---\n${'word '.repeat(words)}`);
    card(120);
    await compile(['a']);
    card(50);
    await compile(['a'], { maxEntityWords: 100 });
    card(80);
    await compile(['a'], { maxEntityWords: 100 });
    card(120);
    await compile(['a'], { maxEntityWords: 100 });
    expect(prompts().map((p) => p.includes('below 100 words'))).toEqual([false, false, true, true]);
    expect(prompts().map((p) => p.includes('condense it while merging'))).toEqual([false, false, false, true]);
  });
});
