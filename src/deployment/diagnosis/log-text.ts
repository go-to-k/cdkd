import { displaySafe, truncateCodePoints } from '../../utils/display-safe.js';

export type TextMasker = (text: string) => string;

export const MAX_LOG_LINES = 30;
const MAX_LINE_CODE_POINTS = 500;

/** A handler that logs its event prints cdkd's pre-signed response URL, which is a credential. */
const SIGNED_QUERY =
  /(X-Amz-(?:Signature|Security-Token|Credential)(?:=|%3D))(?:(?!\\u0026)[^&\s"'<>\\])+/gi;

const ESCAPED: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

/** One pass, so `\\n` becomes a backslash and an `n`, never a newline. */
function unescapeJsonLayer(text: string): string {
  return text.replace(/\\(?:u([0-9a-fA-F]{4})|(.))/g, (_, hex: string | undefined, char: string) =>
    hex === undefined ? (ESCAPED[char] ?? char) : String.fromCharCode(parseInt(hex, 16))
  );
}

/** Masks before anything is cut: a cut secret no longer matches its own value. */
export function maskLogText(text: string, mask: TextMasker): string {
  let shown = mask(text);
  // A JSON-dumped value escapes quotes and backslashes, so its raw spelling would not match.
  let unescaped = shown;
  for (let level = 0; level < 3 && unescaped.includes('\\'); level++) {
    unescaped = unescapeJsonLayer(unescaped);
    const masked = mask(unescaped);
    if (masked !== unescaped) {
      shown = masked;
      unescaped = masked;
    }
  }
  return shown.replace(SIGNED_QUERY, '$1***');
}

export function displayLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const cut = truncateCodePoints(displaySafe(line).trimEnd(), MAX_LINE_CODE_POINTS);
      return cut.truncated ? `${cut.text}...` : cut.text;
    })
    .filter((line) => line.trim() !== '');
}

export function lastLines(lines: readonly string[]): string[] {
  const omitted = lines.length - MAX_LOG_LINES;
  if (omitted <= 0) return [...lines];
  return [`... (${omitted} earlier line(s) not shown)`, ...lines.slice(-MAX_LOG_LINES)];
}

const LAMBDA_PLATFORM_LINE = /^(INIT_START|START RequestId:|END RequestId:|REPORT RequestId:)/;

/** Undefined for a Lambda platform line. */
export function lambdaLogMessage(raw: string): string | undefined {
  const line = raw.trimEnd();
  if (LAMBDA_PLATFORM_LINE.test(line)) return undefined;
  if (line.startsWith('{')) {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (typeof parsed['type'] === 'string' && parsed['type'].startsWith('platform.')) {
        return undefined;
      }
      const message = parsed['message'] ?? parsed['errorMessage'];
      if (typeof message === 'string') {
        const level = typeof parsed['level'] === 'string' ? `${parsed['level']} ` : '';
        const stack = Array.isArray(parsed['stackTrace'])
          ? parsed['stackTrace'].filter((frame) => typeof frame === 'string')
          : [];
        return [`${level}${message}`, ...stack].join('\n');
      }
    } catch {
      // Not JSON: shown as is.
    }
    return line;
  }
  const parts = line.split('\t');
  return parts.length >= 4 && /^\d{4}-\d{2}-\d{2}T/.test(parts[0]!)
    ? `${parts[2]} ${parts.slice(3).join('\t')}`
    : line;
}
