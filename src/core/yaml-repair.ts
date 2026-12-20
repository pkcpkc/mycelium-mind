import YAML from 'yaml';

/** Parses YAML that has to be a mapping. Throws if it is invalid or something else. */
export function parseYamlMapping(yaml: string): Record<string, any> {
  const parsed = YAML.parse(yaml);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected a mapping of keys to values');
  }
  return parsed;
}

function parses(yaml: string): boolean {
  try {
    YAML.parse(yaml);
    return true;
  } catch {
    return false;
  }
}

/** Quotes a single-line value that is not valid YAML. Returns null if its meaning is not clear. */
function quoteValue(value: string): string | null {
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
  } else if (/^[[{|>&*!]/.test(value)) {
    return null;
  }
  // A trailing comment cannot be told apart from text
  if (/\s#/.test(value)) return null;
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Fixes the most common YAML mistakes of models without a model call: unescaped quotes inside a quoted
 * string (often a German „quote" closed with a plain `"`), and unquoted values that need quotes.
 * Only changes single-line values that are invalid on their own. Returns null if the result is still invalid.
 */
export function repairYamlLocally(yaml: string): Record<string, any> | null {
  let blockScalarIndent = -1;
  const lines = yaml.split(/\r?\n/).map((line) => {
    const indent = line.search(/\S/);
    if (indent === -1) return line;
    if (blockScalarIndent !== -1) {
      if (indent > blockScalarIndent) return line;
      blockScalarIndent = -1;
    }
    if (/(?:^|[:\-]\s+)[|>][+\-\d]*\s*(?:#.*)?$/.test(line)) {
      blockScalarIndent = indent;
      return line;
    }
    const match = line.match(/^(\s*(?:-\s+)*(?:[\p{L}\p{N}_$-]+:\s+)?)(\S.*?)\s*$/u);
    // Without a bullet or key it is a continuation line
    if (!match || !match[1].trim() || parses(line.trim()) || parses(`x: ${match[2]}`)) return line;
    const quoted = quoteValue(match[2]);
    return quoted === null ? line : match[1] + quoted;
  });
  try {
    return parseYamlMapping(lines.join('\n'));
  } catch {
    return null;
  }
}
