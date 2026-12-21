/**
 * Finds links in wiki pages that lead nowhere, and the page they most likely meant. Never calls a model.
 */
import * as fs from 'fs';
import * as path from 'path';
import { toSafeFilename } from '../utils/fs-utils.js';
import { buildBundleLinkIndex, encodeLinkPath, mapProse, pickLinkTarget, resolveWikilinkTarget } from './okf.js';

const ATTACHMENT_RE = /\.(pdf|txt|png|jpe?g|gif|svg|webp|mp3|wav|m4a|ogg|flac|aac|opus|webm|wma|mp4|csv|docx?|xlsx?|pptx?)$/i;
/** A Markdown link or image (groups 1 to 3), or a wikilink (groups 4 and 5). Paths may contain balanced parentheses. */
const ANY_LINK_RE =
  /(!?)\[((?:[^\[\]\n]|\[[^\[\]\n]*\])*)\]\((<[^<>\n]+>|(?:[^()\n]|\([^()\n]*\))+)\)|(!?)\[\[([^\]\n]+?)\]\]/g;

/** Files of the `wiki/` folder, for finding link targets. */
export interface BundleFiles {
  wikiDir: string;
  /** Paths relative to `wiki/` as stored on disk, by their NFC form. */
  paths: Map<string, string>;
  /** Pages by looseKey of their name, without archived files and indexes. */
  pages: Map<string, string[]>;
  /** Files below `assets/` by lowercase name. */
  assets: Map<string, string[]>;
  wikilinks: Map<string, string[]>;
}

const lower = (text: string) => text.normalize('NFC').toLowerCase();
/** Same for names that differ only in case or in separators such as `-`, `_`, `:` and quotes. */
const looseKey = (name: string) => lower(name).replace(/[\s_\-–—:,;.'"’„“”()/\\]+/g, ' ').trim();

export function loadBundleFiles(wikiDir: string): BundleFiles {
  const files: BundleFiles = { wikiDir, paths: new Map(), pages: new Map(), assets: new Map(), wikilinks: buildBundleLinkIndex(wikiDir) };
  const add = (map: Map<string, string[]>, key: string, rel: string) => map.set(key, [...(map.get(key) ?? []), rel]);
  const walk = (dir: string) => {
    if (!fs.existsSync(path.join(wikiDir, dir))) return;
    for (const entry of fs.readdirSync(path.join(wikiDir, dir), { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(rel);
        continue;
      }
      files.paths.set(rel.normalize('NFC'), rel);
      if (rel.startsWith('assets/')) add(files.assets, lower(entry.name), rel);
      else if (entry.name.endsWith('.md') && entry.name !== 'index.md') add(files.pages, looseKey(entry.name.slice(0, -3)), rel);
    }
  };
  walk('');
  return files;
}

/**
 * The file a dead path or name most likely meant, or null if there is none or more than one. A path below
 * `summaries/` or `assets/` only matches files there, because it names a source and not a topic.
 */
export function findTarget(target: string, fileRel: string, files: BundleFiles): string | null {
  const segments = target.replace(/\\/g, '/').split('/').filter((s) => s && s !== '.' && s !== '..');
  const name = segments.at(-1);
  if (!name) return null;
  const folder = segments.length > 1 ? lower(segments.at(-2)!) : '';
  const inFolder = (rel: string) => lower(path.posix.basename(path.posix.dirname(rel))) === folder;

  if (segments.includes('assets') || ATTACHMENT_RE.test(name)) {
    const found = (files.assets.get(lower(name)) ?? []).filter((rel) => !['processed', 'sources'].includes(folder) || inFolder(rel));
    return found.length === 1 ? found[0] : null;
  }

  const base = name.replace(/\.md$/i, '');
  const lookup = (key: string) => {
    const found = (files.pages.get(key) ?? []).filter((rel) => !folder || rel.startsWith('summaries/') === (folder === 'summaries'));
    const sameFolder = found.filter(inFolder);
    return sameFolder.length === 1 ? sameFolder[0] : pickLinkTarget(found, fileRel);
  };
  const key = looseKey(base);
  const exact = lookup(key) ?? lookup(looseKey(toSafeFilename(base).slice(0, -3)));
  if (exact || key.length < 4 || folder === 'summaries') return exact;
  // Cards have singular names. For persons, an "s" makes another name
  const plural = lookup(key.endsWith('s') ? key.slice(0, -1) : `${key}s`);
  return plural && /^collections\/(?!persons?\/)/.test(plural) ? plural : null;
}

function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

const relativeLink = (fileRel: string, target: string) =>
  encodeLinkPath(path.posix.relative(path.posix.dirname(fileRel), target) || path.posix.basename(target));

export interface LinkReport {
  /** Paths of Markdown links to files that do not exist. */
  broken: string[];
  /** Names in wikilinks without a page. Pages may link to a topic before it has a card. */
  unresolved: string[];
  /** Whether `text` repairs at least one link of the kind. */
  fixable: { broken: boolean; unresolved: boolean };
  /**
   * The body with links to the page they most likely meant. Other dead links to pages become wikilinks, which
   * `mm` turns into links again when the page exists.
   */
  text: string;
}

/** Checks the links in the body of a page. Code, `#` anchors, embeds and links to websites are not checked. */
export function checkLinks(body: string, fileRel: string, files: BundleFiles): LinkReport {
  const broken = new Set<string>();
  const unresolved = new Set<string>();
  const fixable = { broken: false, unresolved: false };

  const checkPath = (match: string, bang: string, label: string, destination: string, inTable: boolean): string => {
    const [, link, linkTitle = ''] = destination.replace(/^<(.*)>$/, '$1').trim().match(/^(.*?)(\s+(?:"[^"]*"|'[^']*'))?$/)!;
    const hash = link.indexOf('#');
    const anchor = hash === -1 ? '' : link.slice(hash);
    const target = decode(hash === -1 ? link : link.slice(0, hash));
    if (/^([a-z][a-z\d+.-]*:|\/\/)/i.test(target) || !(/\.md$/i.test(target) || ATTACHMENT_RE.test(target))) return match;

    const resolved = path.posix.normalize(target.startsWith('/') ? target.slice(1) : path.posix.join(path.posix.dirname(fileRel), target));
    const exists = resolved.startsWith('..') ? fs.existsSync(path.join(files.wikiDir, resolved)) : files.paths.has(resolved.normalize('NFC'));
    if (exists) return match;
    broken.add(target);

    const found = findTarget(target, fileRel, files);
    if (found) {
      fixable.broken = true;
      return `${bang}[${label}](${relativeLink(fileRel, found)}${anchor}${linkTitle})`;
    }
    const segments = target.split('/');
    const name = segments.at(-1)!.replace(/\.md$/i, '');
    const wikiName = segments.at(-2) === 'summaries' ? `summaries/${name}` : name;
    // The name must not lead to a page that findTarget ruled out
    const isPage = /\.md$/i.test(target) && !segments.includes('assets') && !bang;
    if (!isPage || !name || /[|#[\]]/.test(name + label) || resolveWikilinkTarget(wikiName, fileRel, files.wikilinks)) return match;
    fixable.broken = true;
    const text = label.trim() && label.trim() !== wikiName ? `${inTable ? '\\|' : '|'}${label.trim()}` : '';
    return `[[${wikiName}${decode(anchor)}${text}]]`;
  };

  const checkWikilink = (match: string, inner: string): string => {
    const [targetPart, ...labelParts] = inner.split(/\\?\|/);
    const [target, ...anchorParts] = targetPart.split('#');
    const name = target.trim();
    if (!/[\p{L}\p{N}]/u.test(name) || resolveWikilinkTarget(name, fileRel, files.wikilinks)) return match;
    if (ATTACHMENT_RE.test(name) && files.assets.has(lower(path.posix.basename(name)))) return match;
    unresolved.add(name);
    const found = findTarget(name, fileRel, files);
    if (!found) return match;
    fixable.unresolved = true;
    const anchor = anchorParts.join('#').trim();
    const label = labelParts.join('|').trim() || (anchor ? `${name} > ${anchor}` : name);
    return `[${label}](${relativeLink(fileRel, found)}${anchor ? `#${encodeURIComponent(anchor)}` : ''})`;
  };

  const text = mapProse(body, (prose, line) =>
    prose.replace(ANY_LINK_RE, (match, bang, label, destination, embed, inner) => {
      if (destination !== undefined) return checkPath(match, bang, label, destination, line.trimStart().startsWith('|'));
      return embed ? match : checkWikilink(match, inner);
    })
  );
  return { broken: [...broken], unresolved: [...unresolved], fixable, text };
}
