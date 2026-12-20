import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { execFileSync } from 'child_process';
import { callOcrModel, callSttModel } from '../utils/openai-api.js';
import { config } from '../utils/config.js';
import { ExtractedAssetContent } from './types.js';
import { emitEvent, toVaultPath } from './hooks.js';
import { logger } from '../utils/logger.js';

const log = logger.withTag('extract');

export const AUDIO_EXTENSIONS = ['.mp3', '.wav', '.m4a', '.ogg', '.flac', '.aac', '.opus', '.webm', '.wma'];

/**
 * Runs OCR on an image file using the configured multimodal LLM.
 */
export async function ocrImage(imgPath: string): Promise<string> {
  const ext = path.extname(imgPath).toLowerCase();
  const format = ext === '.jpg' ? 'jpeg' : ext.slice(1);
  const base64Img = fs.readFileSync(imgPath).toString('base64');

  return await callOcrModel(base64Img, format);
}

/**
 * Transcribes an audio file using the configured STT model.
 */
export async function transcribeAudio(audioPath: string): Promise<string> {
  return await callSttModel(audioPath);
}

/**
 * Processes PDF files using pdftoppm and ocrImage. Throws if any page cannot be read.
 */
export async function processPdf(pdfPath: string, tempDir: string): Promise<string> {
  try {
    fs.mkdirSync(tempDir, { recursive: true });
    try {
      execFileSync('pdftoppm', ['-png', '-r', '150', pdfPath, path.join(tempDir, 'page')], { stdio: 'ignore' });
    } catch (e: any) {
      throw new Error(
        e.code === 'ENOENT'
          ? 'pdftoppm is not installed (it is part of poppler, e.g. `brew install poppler`)'
          : `pdftoppm could not read the PDF: ${e.message}`
      );
    }
    const pageFiles = fs.readdirSync(tempDir)
      .filter(f => f.startsWith('page-') && f.endsWith('.png'))
      .sort();

    const pages: string[] = [];
    for (const pageFile of pageFiles) {
      log.info(`OCRing PDF page: ${pageFile}`);
      try {
        pages.push(await ocrImage(path.join(tempDir, pageFile)));
      } catch (e: any) {
        if (!e.emptyContent) throw e;
        log.warn(`No text found on ${pageFile} of ${path.basename(pdfPath)}. Treating it as a blank page.`);
      }
    }
    if (pages.length === 0) throw new Error('no text found on any page');
    return pages.join('\n\n').trim();
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg'];

/**
 * Reads the text of a binary file via OCR or speech-to-text. Throws if that fails, so the
 * caller can retry later instead of summarizing a placeholder.
 */
export async function extractBinaryText(
  filePath: string,
  absoluteWikiRoot: string
): Promise<{ text: string; extractor: string }> {
  const fileName = path.basename(filePath);
  const ext = path.extname(fileName).toLowerCase();
  if (IMAGE_EXTENSIONS.includes(ext)) {
    return { text: await ocrImage(filePath), extractor: 'ocr' };
  }
  if (ext === '.pdf') {
    const tempPdfDir = path.join(absoluteWikiRoot, 'inbox', `temp-pdf-${path.basename(fileName, path.extname(fileName))}`);
    return { text: await processPdf(filePath, tempPdfDir), extractor: 'pdf-ocr' };
  }
  if (AUDIO_EXTENSIONS.includes(ext)) {
    log.info(`Transcribing audio file: ${fileName} using STT model (${config.sttModelName})...`);
    return { text: await transcribeAudio(filePath), extractor: 'stt' };
  }
  return { text: `[Audio/Binary transcription placeholder for ${fileName}]`, extractor: 'placeholder' };
}

/**
 * Whether a stored transcription is a failure placeholder written by mm <= 0.7.0.
 */
export function isFailedTranscription(text: string): boolean {
  return /^\[(OCR failed for image|PDF Content Placeholder for|Transcription failed for audio) .+\]$/.test(text.trim());
}

/**
 * Extracts and prepares an asset file from inbox/assets into destination folders.
 */
export async function extractAsset(
  filePath: string,
  destDirs: { processedDir: string; sourcesDir: string; dateToday: string; absoluteWikiRoot: string },
  companionMdPath?: string
): Promise<ExtractedAssetContent> {
  const fileName = path.basename(filePath);
  const ext = path.extname(fileName).toLowerCase();
  const isMd = ext === '.md';
  const baseName = path.basename(fileName, ext);

  let rawTextContent = '';
  let companionMetadataContent = '';
  const referencedAssets: string[] = [];
  let extractor = 'text';

  if (isMd || ext === '.txt') {
    rawTextContent = fs.readFileSync(filePath, 'utf8');
    const destProcessed = path.join(destDirs.processedDir, fileName);
    fs.copyFileSync(filePath, destProcessed);
    referencedAssets.push(`wiki/assets/${destDirs.dateToday}/processed/${fileName}`);

    if (isMd) {
      const destSource = path.join(destDirs.sourcesDir, fileName);
      fs.copyFileSync(filePath, destSource);
      referencedAssets.push(`wiki/assets/${destDirs.dateToday}/sources/${fileName}`);
    }
  } else {
    // Extract first: if it fails, nothing has been archived and the file can simply stay in the inbox
    const extracted = await extractBinaryText(filePath, destDirs.absoluteWikiRoot);
    const extractedText = extracted.text;
    extractor = extracted.extractor;

    const destProcessed = path.join(destDirs.processedDir, fileName);
    fs.copyFileSync(filePath, destProcessed);
    referencedAssets.push(`wiki/assets/${destDirs.dateToday}/processed/${fileName}`);

    const txtFilename = `${baseName}_transcription.txt`;
    const destSource = path.join(destDirs.sourcesDir, txtFilename);
    fs.writeFileSync(destSource, extractedText, 'utf8');
    rawTextContent = extractedText;
    referencedAssets.push(`wiki/assets/${destDirs.dateToday}/sources/${txtFilename}`);

    if (companionMdPath && fs.existsSync(companionMdPath)) {
      const companionFileName = path.basename(companionMdPath);
      companionMetadataContent = fs.readFileSync(companionMdPath, 'utf8');
      const companionDestProcessed = path.join(destDirs.processedDir, companionFileName);
      const companionDestSource = path.join(destDirs.sourcesDir, companionFileName);
      fs.copyFileSync(companionMdPath, companionDestProcessed);
      fs.copyFileSync(companionMdPath, companionDestSource);
      referencedAssets.push(`wiki/assets/${destDirs.dateToday}/processed/${companionFileName}`);
      referencedAssets.push(`wiki/assets/${destDirs.dateToday}/sources/${companionFileName}`);
    }
  }

  const fileBuffer = fs.readFileSync(filePath);
  emitEvent('asset.archived', {
    inbox_file: toVaultPath(filePath),
    extension: ext,
    size_bytes: fileBuffer.length,
    sha256: crypto.createHash('sha256').update(fileBuffer).digest('hex'),
    extractor,
    companion_file: companionMdPath && !isMd ? toVaultPath(companionMdPath) : null,
    archived: referencedAssets,
  });

  return {
    rawText: rawTextContent,
    companionMetadata: companionMetadataContent || undefined,
    referencedAssets,
  };
}

/**
 * Loads and extracts text & metadata from an already-archived asset folder during resync.
 */
export function extractArchivedAsset(
  fileName: string,
  paths: { processedPath: string; sourcesPath: string; dateFolder: string },
  mdFiles: string[]
): ExtractedAssetContent {
  const ext = path.extname(fileName).toLowerCase();
  const isMd = ext === '.md';
  const baseName = path.basename(fileName, ext);
  const filePath = path.join(paths.processedPath, fileName);

  const referencedAssets: string[] = [`wiki/assets/${paths.dateFolder}/processed/${fileName}`];
  if (isMd && fs.existsSync(path.join(paths.sourcesPath, fileName))) {
    referencedAssets.push(`wiki/assets/${paths.dateFolder}/sources/${fileName}`);
  }

  let rawTextContent = '';
  let companionMetadataContent = '';

  if (isMd || ext === '.txt') {
    rawTextContent = fs.readFileSync(filePath, 'utf8');
  } else {
    const txtFilename = `${baseName}_transcription.txt`;
    const sourceTxtPath = path.join(paths.sourcesPath, txtFilename);
    if (fs.existsSync(sourceTxtPath)) {
      rawTextContent = fs.readFileSync(sourceTxtPath, 'utf8');
      referencedAssets.push(`wiki/assets/${paths.dateFolder}/sources/${txtFilename}`);
    }

    const companionMd = mdFiles.find(mf => path.basename(mf, '.md') === baseName);
    if (companionMd) {
      const companionPath = path.join(paths.processedPath, companionMd);
      if (fs.existsSync(companionPath)) {
        companionMetadataContent = fs.readFileSync(companionPath, 'utf8');
        referencedAssets.push(`wiki/assets/${paths.dateFolder}/processed/${companionMd}`);
      }
    }
  }

  return {
    rawText: rawTextContent,
    companionMetadata: companionMetadataContent || undefined,
    referencedAssets,
  };
}

/**
 * Like extractArchivedAsset, but reads the original again if OCR/STT failed during ingestion
 * (older versions archived a placeholder).
 */
export async function loadArchivedAsset(
  fileName: string,
  paths: { processedPath: string; sourcesPath: string; dateFolder: string },
  mdFiles: string[],
  absoluteWikiRoot: string
): Promise<ExtractedAssetContent> {
  const extracted = extractArchivedAsset(fileName, paths, mdFiles);
  if (isFailedTranscription(extracted.rawText)) {
    log.info(`Extracting text again from ${fileName} (failed during ingestion)...`);
    extracted.rawText = (await extractBinaryText(path.join(paths.processedPath, fileName), absoluteWikiRoot)).text;
    const baseName = path.basename(fileName, path.extname(fileName));
    fs.writeFileSync(path.join(paths.sourcesPath, `${baseName}_transcription.txt`), extracted.rawText, 'utf8');
  }
  return extracted;
}
