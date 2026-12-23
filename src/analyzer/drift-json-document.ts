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
