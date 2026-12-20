import YAML from 'yaml';

/** Parses YAML that has to be a mapping. Throws if it is invalid or something else. */
export function parseYamlMapping(yaml: string): Record<string, any> {
  // Without `logLevel`, warnings about odd but valid YAML are printed to the console
  const parsed = YAML.parse(yaml, { logLevel: 'error' });
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected a mapping of keys to values');
  }
  return parsed;
}

function parses(yaml: string): boolean {
  try {
    YAML.parse(yaml, { logLevel: 'error' });
    return true;
  } catch {
    return false;
  }
}

/** Quotes a value that is not valid YAML. Returns null if its meaning is not clear. */
function quoteValue(value: string): string | null {
  // `key:>Text`: a block marker has to be followed by a line break, so only the text was meant
  value = value.replace(/^[>|][+-]?(?=\p{L})/u, '');
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    if (value.length > 1 && value.endsWith(quote)) {
      const inner = value.slice(1, -1);
      // `"a", "b"` is more likely a list without brackets than one string
      if (/(["'])\s*,\s*\1/.test(inner)) return null;
      return quote === '"'
        // Keep valid escapes; escape inner quotes and stray backslashes
        ? `"${inner.replace(/\\[0abtnvfre "/\\N_LPxuU]|["\\]/g, (m) => (m.length === 2 ? m : `\\${m}`))}"`
        : `'${inner.replace(/''|'/g, "''")}'`;
    }
    // No closing quote: the string may continue on the next line
    if (!value.slice(1).includes(quote)) return null;
  } else if (/^([{|>]|\[(?!\[[^\]]+\]\]))/.test(value)) {
    // Flow collections and block scalars; a [[wikilink]] is text
    return null;
  }
  // A trailing comment cannot be told apart from text
  if (/\s#/.test(value)) return null;
  return `'${value.replace(/'/g, "''")}'`;
}

const KEY = /^([\p{L}\p{N}_$-]+):(?:\s+(.*))?$/u;
const indentOf = (line: string) => line.search(/\S|$/);
/** Column at which the content after the list dashes starts. */
const contentColumn = (line: string) => line.match(/^\s*(?:-\s+)*/)![0].length;

/** Adds the space missing in `-item` and `key:value`, if the lines before show that one was meant. */
function addMissingSpace(line: string, before: string[]): string {
  const column = contentColumn(line);
  const previous = before.filter((l) => l.trim() && indentOf(l) <= column).at(-1);
  if (/^\s*(?:-[^\s\-\d]|--\p{L})/u.test(line)) {
    const inList = !!previous && (/:\s*$/.test(previous) || (indentOf(previous) === column && /^\s*-\s/.test(previous)));
    return inList ? line.replace(/--?/, '- ') : line;
  }
  const isKey = column === 0 || (!!previous && contentColumn(previous) === column && KEY.test(previous.slice(column).trim()));
  return isKey ? line.replace(/^(\s*[\p{L}_][\p{L}\p{N}_-]*):(?=[^\s:/])/u, '$1: ') : line;
}

/**
 * In a list of texts, `- Note: some text` is read as an object. Turns such items back into text.
 */
function unifyTextLists(mapping: Record<string, any>): Record<string, any> {
  for (const [key, list] of Object.entries(mapping)) {
    if (!Array.isArray(list) || !list.some((item) => typeof item === 'string')) continue;
    mapping[key] = list.map((item) => {
      const entries = item && typeof item === 'object' && !Array.isArray(item) ? Object.entries(item) : [];
      return entries.length === 1 && typeof entries[0][1] === 'string' ? `${entries[0][0]}: ${entries[0][1]}` : item;
    });
  }
  return mapping;
}

/**
 * Fixes the most common YAML mistakes of models without a model call:
 * - unescaped quotes inside a quoted string, often a German „quote" closed with a plain `"`,
 * - unquoted text that needs quotes, also if it continues on the next lines,
 * - a missing space after a list dash or key, and wrong indentation inside a block scalar.
 * Entries that are valid on their own are not changed. Returns null if the result is still invalid.
 */
export function repairYamlLocally(yaml: string): Record<string, any> | null {
  const lines = yaml.split(/\r?\n/);
  const out: string[] = [];

  /** Lines after `start` that are indented deeper than `column`, without blank lines at the end. */
  const deeperLines = (start: number, column: number) => {
    let end = start + 1;
    for (let i = start + 1; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      if (indentOf(lines[i]) <= column) break;
      end = i + 1;
    }
    return lines.slice(start + 1, end);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim() ? addMissingSpace(lines[i], out) : lines[i];
    const column = contentColumn(line);
    const prefix = line.slice(0, column);
    const content = line.slice(column).trim();
    const dash = prefix.lastIndexOf('-');
    const key = content.match(KEY);

    if (/(?:^|:\s+)[|>][+\-\d]*\s*(?:#.*)?$/.test(content)) {
      const block = deeperLines(i, key || dash === -1 ? column : dash);
      const indent = indentOf(block.find((l) => l.trim()) ?? '');
      out.push(line, ...block.map((l) => (l.trim() && indentOf(l) < indent ? ' '.repeat(indent) + l.trim() : l)));
      i += block.length;
      continue;
    }
    // A key with nested content, or a line that is neither a list item nor a key
    if (!content || (key && !key[2]) || (!key && dash === -1)) {
      out.push(line);
      continue;
    }

    let more = deeperLines(i, column);
    let isText = !key;
    if (dash !== -1) {
      const item = deeperLines(i, dash);
      const siblings = item.filter((l) => l.trim() && indentOf(l) <= column);
      const isObject = siblings.length > 0 && siblings.every((l) => /^(?:[\p{L}\p{N}_$-]+|"[^"]*"|'[^']*'):(?:\s|$)/u.test(l.trim()));
      // `- Note: some text` that goes on at the same column is text, not an object
      if (!isObject && (!key || siblings.length > 0)) {
        isText = true;
        more = item;
      } else if (!key) {
        out.push(line);
        continue;
      }
    }
    const entry = [line, ...more];
    i += more.length;
    const value = [isText ? content : key![2], ...more.map((l) => l.trim()).filter(Boolean)].join(' ').trim();
    const quoted = parses(entry.join('\n')) || more.some((l) => /^\s*-\s/.test(l)) ? null : quoteValue(value);
    out.push(...(quoted === null ? entry : [`${prefix}${isText ? '' : `${key![1]}: `}${quoted}`]));
  }

  try {
    return unifyTextLists(parseYamlMapping(out.join('\n')));
  } catch {
    return null;
  }
}
