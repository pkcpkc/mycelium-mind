import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import { callAgenticModel, isNonRecoverableError, Message } from '../utils/openai-api.js';
import {
  toSafeFilename,
  cleanMarkdownResponse
} from '../utils/fs-utils.js';
import { parseSchema, loadAndInjectSchemaProperties } from '../utils/schema-parser.js';
import { asyncPool } from '../utils/async-pool.js';
import { trackEngineWrite } from '../utils/git.js';
import { emitEvent, pageExisted, toVaultPath } from './hooks.js';
import { parseFrontmatterFromString } from '../utils/fs-utils.js';
import { CompilerStats, SourceReference, SummaryFrontmatter } from './types.js';
import { extendPage } from './page-extension.js';
import { agentActor, countWords, finalizeEntityCard, okfTimestamp, readSources, splitFrontmatter, toBundlePath, withoutFrontmatterFields } from './okf.js';
import { parseYamlMapping, repairYamlLocally } from './yaml-repair.js';
import { CheckResult } from './checks.js';
import { checkAndCorrect } from './line-fix.js';
import { DEFAULT_MIN_CONDENSED_SHARE } from '../utils/config.js';
import { elapsed, logger } from '../utils/logger.js';

const log = logger.withTag('compile');

export interface SchemaTemplateInfo {
  promptTemplate: string;
  schemaProperties: string;
  fields?: string[];
}

export interface SummarySynthesisResult {
  frontmatter: SummaryFrontmatter;
  bodyContent: string;
  fullMarkdown: string;
  summaryPath: string;
}

/**
 * Parses clean properties YAML block from schema YAML (stripping $meta).
 */
export function parseSchemaProperties(yamlContent: string): string {
  try {
    const parsed = parseSchema(yamlContent);
    return parsed.cleanSchemaYaml;
  } catch (e: any) {
    log.error('Failed to parse schema YAML:', e.message);
    return '';
  }
}

/**
 * Assembles dynamic summary prompt template with schema extensions from active collection plugins.
 */
export function loadSummaryPromptTemplate(absoluteWikiRoot: string): {
  summaryPrompt: string;
  activeSchemas: string[];
} {
  const summaryPromptTemplate = fs.readFileSync(path.join(absoluteWikiRoot, 'config', 'summary', 'prompt.md'), 'utf8');
  const summaryBaseSchema = fs.readFileSync(path.join(absoluteWikiRoot, 'config', 'summary', 'schema.yml'), 'utf8');

  const schemasDir = path.join(absoluteWikiRoot, 'plugins', 'collections');
  const schemaInstructions: string[] = [];
  const activeSchemas = fs.existsSync(schemasDir)
    ? fs.readdirSync(schemasDir).filter(f => fs.statSync(path.join(schemasDir, f)).isDirectory())
    : [];

  for (const folder of activeSchemas) {
    const extensionPath = path.join(schemasDir, folder, 'summary-schema-extension.yml');
    if (fs.existsSync(extensionPath)) {
      const fmContent = fs.readFileSync(extensionPath, 'utf8');
      schemaInstructions.push(parseSchemaProperties(fmContent));
    }
  }

  const baseProperties = parseSchemaProperties(summaryBaseSchema);
  const dynamicFrontmatter = [baseProperties, ...schemaInstructions].filter(Boolean).join('\n');
  const summaryPrompt = summaryPromptTemplate.replace('$SCHEMA', dynamicFrontmatter);

  return { summaryPrompt, activeSchemas };
}

/**
 * Strips code fences, delimiters, and surrounding whitespace from a YAML string.
 */
export function sanitizeYamlString(str: string): string {
  let cleaned = cleanMarkdownResponse(str).trim();
  if (cleaned.startsWith('---')) cleaned = cleaned.slice(3).trim();
  if (cleaned.endsWith('---')) cleaned = cleaned.slice(0, -3).trim();
  return cleaned
    .split('\n')
    .filter(line => !line.trim().startsWith('```'))
    .join('\n')
    .trim();
}

/**
 * Repairs malformed YAML frontmatter using the default agentic LLM. Returns null if all attempts fail.
 */
export async function repairFrontmatterWithLLM(
  brokenYaml: string,
  errorMessage: string,
  maxAttempts: number = 2,
  /** Page the frontmatter belongs to, for log lines. */
  label: string = ''
): Promise<Record<string, any> | null> {
  const prefix = `Frontmatter repair${label ? ` (${label})` : ''}:`;
  let currentBroken = brokenYaml;
  let currentError = errorMessage;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    log.warn(`${prefix} Attempt ${attempt}/${maxAttempts} to fix malformed YAML via default model...`);
    try {
      const repairPrompt = `You are a YAML repair specialist. The following YAML frontmatter failed to parse:

Error:
${currentError}

Broken YAML:
${currentBroken}

Instructions:
1. Fix all syntax, indentation, and structure errors (e.g. missing list bullets '-', unescaped characters, misaligned keys).
2. Inside a double-quoted string, escape every inner " as \\". This includes a plain " that closes a typographic quote such as „word".
3. Preserve all existing keys, values, and comments exactly as intended.
4. Return ONLY the repaired, valid YAML without any surrounding markdown code blocks (no \`\`\`yaml) or conversational text.`;

      const response = await callAgenticModel([
        { role: 'system', content: 'You are an expert YAML syntax validator and repair agent. Output valid YAML only.' },
        { role: 'user', content: repairPrompt },
      ]);

      const cleaned = sanitizeYamlString(response);
      let parsed = repairYamlLocally(cleaned);
      if (!parsed) {
        try {
          parsed = parseYamlMapping(cleaned);
        } catch (err) {
          // The next attempt needs the text its error message refers to, unless the answer was not YAML at all
          if (err instanceof YAML.YAMLParseError) currentBroken = cleaned;
          throw err;
        }
      }
      log.info(`${prefix} Successfully repaired YAML frontmatter on attempt ${attempt}.`);
      return parsed;
    } catch (err: any) {
      if (isNonRecoverableError(err)) {
        throw err;
      }
      currentError = err.message || String(err);
      log.warn(`${prefix} Attempt ${attempt} failed: ${currentError}`);
    }
  }

  log.warn(`${prefix} All repair attempts failed.`);
  return null;
}

/**
 * Splits a page written by the model into its frontmatter YAML and body. Also handles a missing `---`
 * delimiter. `yaml` is null if there is no frontmatter.
 */
export function splitModelPage(text: string): { yaml: string | null; body: string } {
  // Drop a line such as "Here is the page:" in front of the frontmatter
  const page = text.replace(/^(?!---|#)[^\n]+\n\s*(?=---\r?\n[\w$-]+:)/, '');
  const split = splitFrontmatter(page);
  // A heading inside the block means the closing `---` is missing and a later horizontal rule matched
  if (split.yaml !== null && !/^#[ \t]/m.test(split.yaml)) return { yaml: split.yaml, body: split.body.trim() };
  const headingIdx = page.search(/\n#[ \t]/);
  if (headingIdx !== -1 && /^(---\r?\n|[\w$-]+:(\s|$))/.test(page)) {
    return { yaml: page.slice(0, headingIdx), body: page.slice(headingIdx).trim() };
  }
  return { yaml: null, body: page };
}

/**
 * Writes new frontmatter for a finished page. Much cheaper than writing the whole page again, and the
 * text stays as it is. Throws if the answer is not valid either.
 */
export async function regenerateFrontmatter(body: string, instructions: string, label: string): Promise<Record<string, any>> {
  log.info(`Frontmatter (${label}): Generating it again from the page text...`);
  const response = await callAgenticModel([
    { role: 'system', content: 'You write YAML frontmatter for existing wiki pages. Output valid YAML only.' },
    {
      role: 'user',
      content: `Write the YAML frontmatter for the finished page below.

Take the fields and the rules for their values from these instructions. Ignore what they say about the page text:
<<<<INSTRUCTIONS>>>>
${instructions}
<<<<END_INSTRUCTIONS>>>>

<<<<PAGE>>>>
${body}
<<<<END_PAGE>>>>

Return ONLY the YAML, without the page text, code block wraps or explanations. Use \`[]\` for lists without entries.
Inside a double-quoted string, escape every inner " as \\". This includes a plain " that closes a typographic quote such as „word".`,
    },
  ]);
  const answer = cleanMarkdownResponse(response);
  const yaml = sanitizeYamlString(splitModelPage(answer).yaml ?? answer);
  const repaired = repairYamlLocally(yaml);
  if (repaired) return repaired;
  try {
    return parseYamlMapping(yaml);
  } catch (e: any) {
    throw new Error(`Frontmatter is invalid and could not be generated again: ${e.message}`);
  }
}

/**
 * Gets valid frontmatter for a page in a fixed number of steps: fix it in code, let the model repair it
 * (2 attempts), generate it again from the page text (1 attempt, needs `instructions`). Throws if all
 * fail, so the caller can retry later instead of saving a page without its metadata.
 */
export async function recoverFrontmatter(
  yaml: string | null,
  body: string,
  options: { label: string; instructions?: string }
): Promise<{ frontmatter: Record<string, any>; usedModel: boolean }> {
  const { label, instructions } = options;
  const clean = yaml === null ? '' : sanitizeYamlString(yaml);
  if (clean) {
    let error: string;
    try {
      return { frontmatter: parseYamlMapping(clean), usedModel: false };
    } catch (e: any) {
      error = e.message;
    }
    const local = repairYamlLocally(clean);
    if (local) return { frontmatter: local, usedModel: false };
    log.warn(`Invalid frontmatter (${label}): ${error}`);
    const repaired = await repairFrontmatterWithLLM(clean, error, 2, label);
    if (repaired) return { frontmatter: repaired, usedModel: true };
  }
  if (!instructions) throw new Error(`Frontmatter is ${clean ? 'invalid and could not be repaired' : 'missing'}`);
  return { frontmatter: await regenerateFrontmatter(body, instructions, label), usedModel: true };
}

/**
 * Synthesizes a summary from raw content + companion metadata using LLM.
 */
export async function synthesizeSummary(
  rawText: string,
  companionMetadata: string | undefined,
  baseName: string,
  summaryPrompt: string,
  referencedAssets: string[],
  /** Vault whose check for summaries is applied. Unset: no check. */
  absoluteWikiRoot?: string
): Promise<{
  frontmatter: SummaryFrontmatter;
  bodyContent: string;
  fullMarkdown: string;
  frontmatterRepaired: boolean;
  checks: CheckResult;
}> {
  const combinedInput = companionMetadata
    ? `Companion Metadata Context:\n${companionMetadata}\n\nSource Content:\n${rawText}`
    : rawText;
  const messages: Message[] = [
    { role: 'system', content: summaryPrompt },
    { role: 'user', content: combinedInput },
  ];

  const toPage = async (answer: string) => {
    const { yaml, body: bodyContent } = splitModelPage(cleanMarkdownResponse(answer));
    const { frontmatter, usedModel: frontmatterRepaired } = await recoverFrontmatter(yaml, bodyContent, {
      label: baseName,
      instructions: summaryPrompt,
    });

    frontmatter.type = 'Summary';
    frontmatter.title = frontmatter.title || baseName;
    frontmatter.generated = {
      by: agentActor(),
      at: okfTimestamp(),
    };
    frontmatter.status = 'stable';
    frontmatter.sources = referencedAssets.map(asset => ({
      resource: toBundlePath(asset),
      title: path.basename(asset),
    }));
    frontmatter.assets = referencedAssets;
    const text = `---\n${YAML.stringify(frontmatter)}---\n${bodyContent}`;
    return { answer, frontmatter: frontmatter as SummaryFrontmatter, bodyContent, text, frontmatterRepaired };
  };

  let page = await toPage(await callAgenticModel(messages));
  let checks: CheckResult = { findings: [], redos: 0 };
  if (absoluteWikiRoot) {
    ({ page, result: checks } = await checkAndCorrect({
      root: absoluteWikiRoot,
      path: `wiki/summaries/${toSafeFilename(String(page.frontmatter.title))}`,
      page,
      sources: combinedInput,
      withText: (current, text) => {
        const { yaml, body } = splitFrontmatter(text);
        return { ...current, text, frontmatter: parseYamlMapping(yaml!) as SummaryFrontmatter, bodyContent: body };
      },
      redo: async (instruction, current) => toPage(await callAgenticModel([
        ...messages,
        { role: 'assistant', content: current.answer },
        { role: 'user', content: instruction },
      ])),
    }));
  }

  return {
    frontmatter: page.frontmatter,
    bodyContent: page.bodyContent,
    fullMarkdown: page.text,
    frontmatterRepaired: page.frontmatterRepaired,
    checks,
  };
}

/**
 * Pre-loads prompt & properties templates for active collection schemas.
 */
export function loadCollectionSchemaTemplates(
  absoluteWikiRoot: string,
  activeSchemas: string[]
): Record<string, SchemaTemplateInfo | null> {
  const schemasDir = path.join(absoluteWikiRoot, 'plugins', 'collections');
  const templates: Record<string, SchemaTemplateInfo | null> = {};

  for (const schemaName of activeSchemas) {
    templates[schemaName] = null;
    const schemaPromptPath = path.join(schemasDir, schemaName, 'prompt.md');
    const schemaPropertiesPath = path.join(schemasDir, schemaName, 'schema.yml');

    if (!fs.existsSync(schemaPromptPath) || !fs.existsSync(schemaPropertiesPath)) {
      continue;
    }

    const promptContentRaw = fs.readFileSync(schemaPromptPath, 'utf8');
    let promptTemplate = promptContentRaw;
    let targetFields: string[] | undefined;

    const frontmatterMatch = promptContentRaw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (frontmatterMatch) {
      try {
        const promptConfig = YAML.parse(frontmatterMatch[1]) || {};
        promptTemplate = promptContentRaw.slice(frontmatterMatch[0].length);
        if (promptConfig.fields) {
          targetFields = Array.isArray(promptConfig.fields) ? promptConfig.fields : [promptConfig.fields];
        }
      } catch (e: any) {
        log.error(`Failed to parse prompt frontmatter for plugin ${schemaName}:`, e.message);
      }
    }

    const rawSchemaContent = fs.readFileSync(schemaPropertiesPath, 'utf8');
    const schemaProperties = loadAndInjectSchemaProperties(rawSchemaContent, schemaName);

    templates[schemaName] = {
      promptTemplate,
      schemaProperties,
      fields: targetFields,
    };
  }

  return templates;
}

export interface EntityCompileTask {
  schemaName: string;
  entityName: string;
  summaryContent: string;
  summaryPath: string;
}

/**
 * Lists the entity names a summary frontmatter references, per collection schema.
 */
export function collectEntityNames(
  frontmatter: any,
  activeSchemas: string[],
  schemaTemplates: Record<string, SchemaTemplateInfo | null>
): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  const entities = frontmatter || {};

  for (const schemaName of activeSchemas) {
    const template = schemaTemplates[schemaName];
    if (!template) continue;

    // Use explicitly defined target fields, defaulting to schemaName and singular form
    const targetFields: string[] = (template.fields && template.fields.length > 0)
      ? template.fields
      : [schemaName, schemaName.replace(/s$/, '')];

    const summaryKeys = targetFields.filter(k => entities[k] !== undefined);
    if (summaryKeys.length === 0) continue;

    for (const key of summaryKeys) {
      const entityList = entities[key];
      if (!Array.isArray(entityList)) continue;

      for (const entityVal of entityList) {
        let entityName = '';
        if (typeof entityVal === 'string') {
          entityName = entityVal.trim();
        } else if (typeof entityVal === 'object' && entityVal !== null) {
          entityName = String(entityVal.name || entityVal.title || '').trim();
        }

        if (entityName) {
          (result[schemaName] ||= []).push(entityName);
        }
      }
    }
  }

  return result;
}

/**
 * Extracts entity compile tasks from a summary frontmatter and collection schemas.
 */
export function extractEntityTasksForSummary(
  summary: { summaryPath: string; frontmatter: any },
  activeSchemas: string[],
  schemaTemplates: Record<string, SchemaTemplateInfo | null>
): EntityCompileTask[] {
  const summaryContent = fs.readFileSync(summary.summaryPath, 'utf8');
  const names = collectEntityNames(summary.frontmatter, activeSchemas, schemaTemplates);
  const tasks: EntityCompileTask[] = [];
  for (const [schemaName, entityNames] of Object.entries(names)) {
    for (const entityName of entityNames) {
      tasks.push({ schemaName, entityName, summaryContent, summaryPath: summary.summaryPath });
    }
  }
  return tasks;
}

/**
 * Emits summary.created / summary.updated for a summary page just written.
 */
export function emitSummaryEvent(options: {
  summaryPath: string;
  frontmatter: SummaryFrontmatter;
  existed: boolean;
  activeSchemas: string[];
  schemaTemplates: Record<string, SchemaTemplateInfo | null>;
  frontmatterRepaired?: boolean;
  checks?: CheckResult;
  durationMs: number;
}): void {
  const { summaryPath, frontmatter, existed, activeSchemas, schemaTemplates } = options;
  emitEvent(existed ? 'summary.updated' : 'summary.created', {
    path: toVaultPath(summaryPath),
    title: frontmatter.title,
    status: frontmatter.status ?? null,
    tags: frontmatter.tags ?? [],
    sources: frontmatter.sources ?? [],
    assets: frontmatter.assets ?? [],
    generated: frontmatter.generated ?? null,
    entities: collectEntityNames(frontmatter, activeSchemas, schemaTemplates),
    frontmatter_repaired: !!options.frontmatterRepaired,
    checks: options.checks ?? { findings: [], redos: 0 },
    duration_ms: options.durationMs,
  });
}

/**
 * Emits entity.created / entity.updated for a compiled entity card.
 */
export function emitEntityEvent(options: {
  schemaName: string;
  entityName: string;
  result: CompiledCard;
  sourceSummaries: string[];
  durationMs: number;
}): void {
  const { schemaName, entityName, result } = options;
  const fm = parseFrontmatterFromString(result.compiledText) || {};
  emitEvent(result.created ? 'entity.created' : 'entity.updated', {
    collection: schemaName,
    name: entityName,
    path: toVaultPath(result.entityPath),
    title: fm.title || fm.name || entityName,
    type: fm.type ?? null,
    tags: Array.isArray(fm.tags) ? fm.tags : (fm.tags ? [fm.tags] : []),
    status: fm.status ?? null,
    source_summaries: options.sourceSummaries.map(toVaultPath),
    sources_count: options.sourceSummaries.length,
    llm_batches: result.batches,
    checks: result.checks ?? { findings: [], redos: 0 },
    duration_ms: options.durationMs,
  });
}

export interface SummarySourceContext {
  summaryTitle: string;
  summaryPath: string;
  summaryContent: string;
}

export interface GroupedEntityTask {
  schemaName: string;
  entityName: string;
  sources: SummarySourceContext[];
}

/**
 * Deduplicates and groups entity compile tasks across summaries by unique entity.
 */
export function deduplicateEntityTasks(
  tasks: EntityCompileTask[]
): GroupedEntityTask[] {
  const groups = new Map<string, { schemaName: string; entityName: string; sources: SummarySourceContext[] }>();

  for (const task of tasks) {
    const key = `${task.schemaName}::${task.entityName.toLowerCase().trim()}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        schemaName: task.schemaName,
        entityName: task.entityName.trim(),
        sources: [],
      };
      groups.set(key, group);
    }
    // Prevent duplicate summaries from the exact same file path in the same group
    if (!group.sources.some(s => s.summaryPath === task.summaryPath)) {
      const summaryTitle = path.basename(task.summaryPath, path.extname(task.summaryPath));
      group.sources.push({
        summaryTitle,
        summaryPath: task.summaryPath,
        summaryContent: task.summaryContent,
      });
    }
  }

  return Array.from(groups.values());
}

/** Share of the word target at which a card starts to get the length instruction. */
const LENGTH_TARGET_THRESHOLD = 0.7;


/**
 * Instruction that keeps a large card below the word target, or '' while it is still small.
 * `force` adds it for any size, after an answer was too long for the model.
 */
function lengthInstruction(existingContent: string, maxWords: number, force = false): string {
  if (maxWords <= 0) return '';
  const words = bodyWords(existingContent);
  if (!force && words < maxWords * LENGTH_TARGET_THRESHOLD) return '';
  return `

## Length Limit (overrides any instruction above to append or to keep everything)

${force ? 'A previous answer was too long and was cut off. ' : ''}The whole page body must stay below ${maxWords} words. The existing content has about ${words} words${
    words > maxWords ? ', so condense it while merging' : ''
  }.
- Organize by topic, not by source. Group sources that say the same into one statement and cite only the most important or most recent ones.
- Keep definitions, key facts, and points where sources differ or changed. Drop individual details and repetition first.
- Keep every required section, and finish the page completely.
`;
}

/**
 * Word target after a cut-off answer: clearly below the length at which it was cut off.
 */
function condensedTarget(answerWords: number, existingContent: string, maxWords: number): number {
  const reached = Math.max(answerWords, countWords(splitFrontmatter(existingContent).body));
  const target = Math.max(300, Math.floor(reached * 0.7));
  return maxWords > 0 ? Math.min(maxWords, target) : target;
}

/** Below this number of words, a shorter text says nothing about lost content. */
const MIN_WORDS_TO_KEEP = 200;

/** A longer page is not written again as a whole, also without a word target. */
const MAX_REWRITE_WORDS = 4000;

const bodyWords = (page: string) => countWords(splitFrontmatter(page).body);

/**
 * Number of words a card needs at least after it was written again. It may be condensed down to the size at
 * which the length instruction starts. 0 means no minimum.
 */
function minimumWords(existing: number, maxWords: number): number {
  if (existing < MIN_WORDS_TO_KEEP) return 0;
  return Math.floor(0.9 * (maxWords > 0 ? Math.min(existing, maxWords * LENGTH_TARGET_THRESHOLD) : existing));
}

/** Schema of a collection with the placeholders of one card filled in. */
export function cardSchema(template: SchemaTemplateInfo, entityName: string, timestamp: string): string {
  return template.schemaProperties.replace(/\$VALUE/g, entityName).replace(/\$TIMESTAMP/g, timestamp);
}

/**
 * Returns the page with valid frontmatter, see recoverFrontmatter. Valid pages are returned unchanged.
 */
export async function ensureValidFrontmatter(
  text: string,
  options: { label: string; instructions?: string }
): Promise<string> {
  const { yaml } = splitFrontmatter(text);
  if (yaml !== null) {
    try {
      parseYamlMapping(yaml);
      return text;
    } catch {
      // recovered below
    }
  }
  const page = splitModelPage(text);
  const { frontmatter } = await recoverFrontmatter(page.yaml, page.body, options);
  return `---\n${YAML.stringify(frontmatter)}---\n${page.body}`;
}

export interface CompileCardOptions {
  absoluteWikiRoot: string;
  schemaName: string;
  entityName: string;
  summaryContent?: string;
  sources?: SummarySourceContext[];
  maxSummariesPerBatch?: number;
  /** Word target for large cards; 0 or unset means no target. */
  maxEntityWords?: number;
  /** See IngestionSettings. */
  minCondensedShare?: number;
  /** Absolute paths of the summaries `summaryContent` came from, recorded as OKF `sources`. */
  sourcePaths?: string[];
  template: SchemaTemplateInfo;
  /** Requests sent at the same time for a card with many sources. */
  concurrency?: number;
}

export interface CompiledCard {
  entityPath: string;
  compiledText: string;
  created: boolean;
  batches: number;
  checks?: CheckResult;
}

/**
 * Compiles or updates a collection entity card via LLM.
 */
export async function compileEntityCard(options: CompileCardOptions): Promise<CompiledCard> {
  const { absoluteWikiRoot, schemaName, entityName, summaryContent, sources, maxSummariesPerBatch = 5, maxEntityWords = 0, minCondensedShare = DEFAULT_MIN_CONDENSED_SHARE, template, concurrency = 1 } = options;
  const wikiDir = path.join(absoluteWikiRoot, 'wiki');
  const collectionFolder = path.join(wikiDir, 'collections', schemaName);
  fs.mkdirSync(collectionFolder, { recursive: true });

  const entityFilename = toSafeFilename(entityName);
  const entityPath = path.join(collectionFolder, entityFilename);
  const created = !pageExisted(entityPath);

  // If sources array is provided and exceeds maxSummariesPerBatch, partition into sub-batches to process sequentially
  const sourceBatches: SummarySourceContext[][] = [];
  if (sources && sources.length > 0) {
    const batchSize = Math.max(1, maxSummariesPerBatch);
    for (let i = 0; i < sources.length; i += batchSize) {
      sourceBatches.push(sources.slice(i, i + batchSize));
    }
  } else {
    sourceBatches.push([]);
  }

  let finalCompiledText = '';
  let checks: CheckResult | undefined;

  for (const [batchIdx, batch] of sourceBatches.entries()) {
    const partStartTime = Date.now();
    let existingContent = '';
    if (fs.existsSync(entityPath)) {
      existingContent = fs.readFileSync(entityPath, 'utf8');
    }

    // The engine keeps the source list itself: copying it would use up the model's output on large cards
    const existingForPrompt = withoutFrontmatterFields(existingContent, ['sources', 'generated']);
    const forPrompt = (summary: string) => withoutFrontmatterFields(summary, ['sources', 'assets', 'generated']);

    let formattedSummaryContent = '';
    if (batch.length > 0) {
      if (batch.length === 1) {
        formattedSummaryContent = `### Source: ${batch[0].summaryTitle}\n\n${forPrompt(batch[0].summaryContent)}`;
      } else {
        formattedSummaryContent = batch.map((s, idx) => {
          return `### Source ${idx + 1}: ${s.summaryTitle}\n\n${forPrompt(s.summaryContent)}`;
        }).join('\n\n---\n\n');
      }
    } else {
      formattedSummaryContent = forPrompt(summaryContent || '');
    }

    const timestamp = okfTimestamp();
    const evaluatedSchema = cardSchema(template, entityName, timestamp);

    const basePrompt = template.promptTemplate
      .replace(/\$SCHEMA/g, evaluatedSchema)
      .replace(/\$VALUE/g, entityName)
      .replace(/\$TIMESTAMP/g, timestamp)
      .replace(/\$EXISTING_CONTENT/g, existingForPrompt || '(empty)')
      .replace(/\$SUMMARY_CONTENT/g, formattedSummaryContent);
    const existingWords = bodyWords(existingContent);
    const condense = lengthInstruction(existingContent, maxEntityWords);
    const keep = minimumWords(existingWords, maxEntityWords) > 0
      ? `\n\nThe existing content has about ${existingWords} words. Keep its statements and references, and add the new information. The page must not get shorter.\n`
      : '';
    const prompt = basePrompt + (condense || keep);

    const systemInstructions = `You are an expert knowledge extraction agent specialized in compiling and updating ${schemaName} entity cards.
Adhere strictly to the schema specification, link normalization rules, and target markdown structure.`;

    const label = `${schemaName}/${entityName}`;
    let messages: Message[] = [{ role: 'system', content: systemInstructions }, { role: 'user', content: prompt }];
    const ask = (content: string, options?: { retryTruncated: boolean }) => {
      messages = [{ role: 'system', content: systemInstructions }, { role: 'user', content }];
      return callAgenticModel(messages, options);
    };
    /** Paths of the sources that are part of the card after this step. */
    const mergedPaths = batch.length > 0 ? batch.map((s) => s.summaryPath) : (options.sourcePaths || []);
    const withSources = (answer: string) => {
      const refs: SourceReference[] = mergedPaths.map((p) => ({
        resource: toBundlePath(path.relative(wikiDir, p)),
        title: path.basename(p, '.md'),
      }));
      const text = finalizeEntityCard(answer, {
        entityName,
        schemaName,
        sources: [...readSources(existingContent), ...refs],
        at: timestamp,
      });
      return { answer, text };
    };
    const toCard = async (response: string) =>
      withSources(await ensureValidFrontmatter(cleanMarkdownResponse(response), { label, instructions: evaluatedSchema }));

    /** Sources not merged into the saved card yet. */
    let remaining = sourceBatches.slice(batchIdx).flat();
    let failure = '';
    let finished = batchIdx === sourceBatches.length - 1;
    const save = (text: string) => {
      fs.writeFileSync(entityPath, text, 'utf8');
      trackEngineWrite(entityPath);
    };

    /** Keeps the page and adds statements from all remaining sources to it, so that no content can get lost. */
    const extend = async () => {
      finished = true;
      const queue = remaining;
      const items = queue.length > 0
        ? queue.map((s) => ({ title: s.summaryTitle, content: forPrompt(s.summaryContent) }))
        : [{ title: entityName, content: formattedSummaryContent }];
      if (queue.length > 0) mergedPaths.length = 0;
      const result = await extendPage(
        await ensureValidFrontmatter(existingForPrompt, { label, instructions: evaluatedSchema }),
        items,
        {
          subject: entityName,
          batchSize: Math.max(1, maxSummariesPerBatch),
          concurrency,
          maxWords: maxEntityWords,
          minCondensedShare,
          ask: async (content) => cleanMarkdownResponse(
            await callAgenticModel([{ role: 'system', content: systemInstructions }, { role: 'user', content }], { retryTruncated: false })
          ),
          isFatal: isNonRecoverableError,
          onAdded: (page, added) => {
            const sources = added.map((i) => queue[i]).filter(Boolean);
            mergedPaths.push(...sources.map((s) => s.summaryPath));
            remaining = remaining.filter((s) => !sources.includes(s));
            save(withSources(page).text);
          },
          log: {
            info: (message) => log.info(`${entityName}: ${message}`),
            warn: (message) => log.warn(`${entityName}: ${message}`),
            debug: (message) => log.debug(`${entityName}: ${message}`),
          },
        }
      );
      remaining = result.missing.map((i) => queue[i]).filter(Boolean);
      failure = result.reason;
      if (result.missing.length === items.length) throw new Error(failure);
      return withSources(result.page);
    };

    /** Lets the model write the page again with the new sources merged in. */
    const rewrite = async () => {
      let rawResponse: string;
      let wordLimit = maxEntityWords;
      try {
        rawResponse = await ask(prompt, { retryTruncated: false });
      } catch (e: any) {
        if (!e.truncated) throw e;
        // The same prompt would most likely be cut off again
        const target = condensedTarget(e.words ?? 0, existingContent, maxEntityWords);
        wordLimit = target;
        log.warn(`The answer for ${label} was cut off at the output token limit. Trying again with a limit of ${target} words...`);
        rawResponse = await ask(basePrompt + lengthInstruction(existingContent, target, true));
      }
      const card = await toCard(rawResponse);
      const minimum = minimumWords(existingWords, wordLimit);
      if (bodyWords(card.text) < minimum) {
        const got = bodyWords(card.text);
        log.info(`${label} got shorter (${existingWords} -> ${got} words), keeping the existing page and adding only statements from the new sources...`);
        return extend();
      }
      return card;
    };

    try {
      // Every rewrite of a page can lose content, so with several parts or a long page it is only extended
      const isLong = remaining.length > batch.length || existingWords > (maxEntityWords || MAX_REWRITE_WORDS);
      let card = await (isLong && existingWords >= MIN_WORDS_TO_KEEP ? extend() : rewrite());
      // Earlier parts are input for the next one, so only the finished card is checked
      if (finished) {
        ({ page: card, result: checks } = await checkAndCorrect({
          root: absoluteWikiRoot,
          collection: schemaName,
          path: `wiki/collections/${schemaName}/${entityFilename}`,
          page: card,
          sources: formattedSummaryContent,
          withText: (current, text) => ({ ...current, text }),
          redo: async (instruction, current) => toCard(await callAgenticModel([
            ...messages,
            { role: 'assistant', content: current.answer },
            { role: 'user', content: instruction },
          ])),
        }));
      }
      finalCompiledText = card.text;
    } catch (e: any) {
      // What is already merged into the card does not need a retry, but the next run has to finish the card
      e.remainingSources = remaining.length > 0 ? remaining : batch;
      throw e;
    }
    save(finalCompiledText);
    if (failure) throw Object.assign(new Error(failure), { remainingSources: remaining });
    if (finished) break;
    log.info(
      `${label} part ${batchIdx + 1}/${sourceBatches.length} done in ${elapsed(partStartTime)} ` +
        `(${existingWords} -> ${bodyWords(finalCompiledText)} words)`
    );
  }

  return { entityPath, compiledText: finalCompiledText, created, batches: sourceBatches.length, checks };
}

/**
 * Filters and groups a list of inbox/asset filenames, pairing companion markdown files with binary assets.
 */
export function filterCompanionFiles(fileList: string[]): {
  filesToProcess: string[];
  mdFiles: string[];
  binaryFiles: string[];
} {
  const mdFiles = fileList.filter(f => f.endsWith('.md'));
  const binaryFiles = fileList.filter(f => !f.endsWith('.md') && !f.endsWith('.txt'));

  const filesToProcess = fileList.filter(file => {
    const ext = path.extname(file).toLowerCase();
    const isMd = ext === '.md';
    const baseName = path.basename(file, ext);
    const hasBinaryCompanion = binaryFiles.some(bf => path.basename(bf, path.extname(bf)) === baseName);
    return !(isMd && hasBinaryCompanion);
  });

  return { filesToProcess, mdFiles, binaryFiles };
}

export interface BatchCompileEntitiesOptions {
  summaries: { summaryPath: string; frontmatter: any }[];
  activeSchemas: string[];
  schemaTemplates: Record<string, SchemaTemplateInfo | null>;
  concurrency: number;
  maxSummariesPerBatch: number;
  maxEntityWords?: number;
  /** See IngestionSettings. */
  minCondensedShare?: number;
  absoluteWikiRoot: string;
  stats: CompilerStats;
  commitPrefix?: string;
  queuedGitCommit: (filePath: string, message: string) => Promise<void>;
  /** Put in front of progress lines, since card counts only cover this batch (e.g. `[chunk 2/10] `). */
  progressPrefix?: string;
}

/** A card that could not be compiled, with the sources not merged into it yet. */
export interface FailedEntityTask extends GroupedEntityTask {
  error: string;
}

export interface CompileEntitiesResult {
  /** Cards still to be compiled, including those not started because of `fatalError`. */
  failures: FailedEntityTask[];
  /** Set when the run has to end (stopped by the user, endpoint unusable). Save `failures`, then rethrow. */
  fatalError?: any;
}

/**
 * Extracts and deduplicates the entity cards referenced by a batch of summaries.
 */
export function groupEntityTasksForSummaries(
  summaries: BatchCompileEntitiesOptions['summaries'],
  activeSchemas: string[],
  schemaTemplates: Record<string, SchemaTemplateInfo | null>
): GroupedEntityTask[] {
  return deduplicateEntityTasks(
    summaries.flatMap((item) => extractEntityTasksForSummary(item, activeSchemas, schemaTemplates))
  );
}

/**
 * Extracts, deduplicates, and compiles entity cards from a batch of summaries with bounded concurrency.
 */
export async function compileEntitiesFromSummaries(options: BatchCompileEntitiesOptions): Promise<CompileEntitiesResult> {
  const tasks = groupEntityTasksForSummaries(options.summaries, options.activeSchemas, options.schemaTemplates);
  return compileGroupedEntityTasks({ ...options, tasks });
}

/**
 * Compiles grouped entity tasks with bounded concurrency. Never throws; see CompileEntitiesResult.
 */
export async function compileGroupedEntityTasks(
  options: Omit<BatchCompileEntitiesOptions, 'summaries' | 'activeSchemas'> & { tasks: GroupedEntityTask[] }
): Promise<CompileEntitiesResult> {
  const {
    tasks: groupedTasks,
    schemaTemplates,
    concurrency,
    maxSummariesPerBatch,
    maxEntityWords,
    minCondensedShare,
    absoluteWikiRoot,
    stats,
    commitPrefix = 'Updated',
    queuedGitCommit,
    progressPrefix = ''
  } = options;

  const failures: FailedEntityTask[] = [];
  if (groupedTasks.length === 0) return { failures };
  const unfinished = new Set(groupedTasks);
  let fatalError: any;

  const schemaTotalTasks: Record<string, number> = {};
  const schemaTaskCounts: Record<string, number> = {};
  for (const t of groupedTasks) {
    schemaTotalTasks[t.schemaName] = (schemaTotalTasks[t.schemaName] || 0) + 1;
    schemaTaskCounts[t.schemaName] = 0;
  }

  const compileTask = async (groupedTask: GroupedEntityTask) => {
    const { schemaName, entityName, sources } = groupedTask;
    const entityStartTime = Date.now();
    const template = schemaTemplates[schemaName];

    if (!template) {
      stats.entitiesFailed[schemaName]++;
      emitEvent('entity.failed', { collection: schemaName, name: entityName, error: 'missing prompt/schema template' });
      unfinished.delete(groupedTask);
      return;
    }

    try {
      const result = await compileEntityCard({
        absoluteWikiRoot,
        schemaName,
        entityName,
        sources,
        maxSummariesPerBatch,
        maxEntityWords,
        minCondensedShare,
        template,
        concurrency,
      });
      const { entityPath } = result;
      unfinished.delete(groupedTask);

      await queuedGitCommit(entityPath, `${commitPrefix} ${schemaName} entity card: ${entityName}`);
      stats.entitiesSuccess[schemaName]++;
      emitEntityEvent({
        schemaName,
        entityName,
        result,
        sourceSummaries: sources.map(s => s.summaryPath),
        durationMs: Date.now() - entityStartTime,
      });
      const taskIdx = ++schemaTaskCounts[schemaName];
      log.info(
        `${progressPrefix}[${schemaName} ${taskIdx}/${schemaTotalTasks[schemaName]}] ${entityName} ` +
          `(${sources.length} source${sources.length === 1 ? '' : 's'}) done in ${elapsed(entityStartTime)}`
      );
    } catch (e: any) {
      if (unfinished.delete(groupedTask)) {
        failures.push({ schemaName, entityName, sources: e.remainingSources ?? sources, error: e.message });
      }
      if (isNonRecoverableError(e)) {
        throw e;
      }
      log.error(`Failed to compile entity ${entityName}:`, e.message);
      stats.entitiesFailed[schemaName]++;
      emitEvent('entity.failed', { collection: schemaName, name: entityName, error: e.message });
    }
  };

  try {
    await asyncPool(concurrency, groupedTasks, compileTask);
  } catch (e: any) {
    fatalError = e;
    for (const task of unfinished) failures.push({ ...task, error: `Not started: ${e.message}` });
  }
  return { failures, fatalError };
}

/**
 * Prints the formatted summary stats after sync or resync completes.
 */
export function printCompilerStats(
  stats: CompilerStats,
  activeSchemas: string[],
  totalSummaries: number,
  mode: 'Sync' | 'Resync'
): void {
  log.info(`${mode === 'Sync' ? 'Sync pipeline' : 'Resync'} complete.`);
  log.info(`- Summaries generated: ${stats.summariesSuccess}/${totalSummaries} (${stats.summariesFailed} failed)`);
  for (const schemaName of activeSchemas) {
    const totalSchemaTasks = stats.entitiesSuccess[schemaName] + stats.entitiesFailed[schemaName];
    const label = schemaName.charAt(0).toUpperCase() + schemaName.slice(1);
    if (mode === 'Sync') {
      log.info(`- ${label} compiled: ${stats.entitiesSuccess[schemaName]}/${totalSchemaTasks} (${stats.entitiesFailed[schemaName]} failed)`);
    } else {
      log.info(`- ${label} compiled: ${stats.entitiesSuccess[schemaName]} (${stats.entitiesFailed[schemaName]} failed)`);
    }
  }
}

