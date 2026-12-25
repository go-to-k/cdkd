import { parse as parseYaml } from 'yaml';

/**
 * A document with a 16+ digit run or a 3-digit exponent keeps the exact string comparison:
 * JSON.parse rounding would make different values equal.
 */
export function parseJsonDocument(text: string): unknown {
  const first = text.trimStart()[0];
  if (first !== '{' && first !== '[') return undefined;
  if (/\d{16}|\d[eE][+-]?\d{3}/.test(text)) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** As `parseJsonDocument`, for a text whose service returns it parsed, which may be YAML too. */
export function parseDocumentText(text: string): unknown {
  const json = parseJsonDocument(text);
  if (json !== undefined || /\d{16}|\d[eE][+-]?\d{3}/.test(text)) return json;
  try {
    const yaml = parseYaml(text, { logLevel: 'error' }) as unknown;
    if (yaml === null || typeof yaml !== 'object') return undefined;
    // Refuses an alias that stands inside its own anchor.
    JSON.stringify(yaml);
    return yaml;
  } catch {
    return undefined;
  }
}
