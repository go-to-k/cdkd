/**
 * A raw NUL makes grep/rg silently skip the whole file, and typecheck, lint and tests do not
 * notice.
 */

export const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  '.gif',
  '.png',
  '.jpg',
  '.jpeg',
  '.ico',
  '.pdf',
  '.zip',
  '.gz',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.mp4',
  '.mov',
  '.webp',
  '.wasm',
]);

/** CR is deliberately not allowed: the repo is LF-only. */
const ALLOWED_CONTROL_BYTES: ReadonlySet<number> = new Set([0x09, 0x0a]);

export interface ControlByteFinding {
  byte: number;
  /** 0-based byte offset. */
  offset: number;
  /** 1-based */
  line: number;
}

export function isBinaryPath(path: string): boolean {
  const basename = path.slice(path.lastIndexOf('/') + 1);
  const dot = basename.lastIndexOf('.');
  if (dot <= 0) return false;
  return BINARY_EXTENSIONS.has(basename.slice(dot).toLowerCase());
}

/** `limit` caps allocation: a binary file yields about one finding per byte. */
export function findControlBytes(content: Uint8Array, limit = 64): ControlByteFinding[] {
  const findings: ControlByteFinding[] = [];
  let line = 1;

  for (let offset = 0; offset < content.length; offset++) {
    const byte = content[offset]!;
    if (byte === 0x0a) {
      line++;
      continue;
    }
    if (ALLOWED_CONTROL_BYTES.has(byte)) continue;
    if (byte < 0x20 || byte === 0x7f) {
      if (findings.length < limit) findings.push({ byte, offset, line });
    }
  }

  return findings;
}

export function describeFinding(path: string, finding: ControlByteFinding): string {
  const hex = `0x${finding.byte.toString(16).padStart(2, '0')}`;
  const where = `${path}:${finding.line}: raw control byte ${hex} at offset ${finding.offset}.`;

  const escapeAdvice = (escape: string) =>
    `In a JS/TS string literal write it as the escape '${escape}' instead (identical at ` +
    `runtime); in a format without string escapes (JSON, Markdown, YAML, shell) remove the ` +
    `byte. If the file is genuinely binary and belongs in the repo, add its extension to ` +
    `BINARY_EXTENSIONS; if it is an UNTRACKED local scratch file, delete it or gitignore it.`;

  if (finding.byte === 0x00) {
    return (
      `${where} grep and rg treat the whole file as BINARY and silently skip it, so every ` +
      `grep-based audit stops seeing this file. ${escapeAdvice('\\0')}`
    );
  }

  if (finding.byte === 0x0d) {
    return (
      `${where} This repo's text files are LF-only; a CR usually means the file has CRLF ` +
      `line endings (a LONE CR is a classic-Mac ending or a deliberate raw CR). Convert the ` +
      `file to LF (e.g. \`dos2unix\`, or check your git core.autocrlf) — do NOT write it as ` +
      `an escape.`
    );
  }

  return (
    `${where} Raw control characters are not valid in this repo's text files. ` +
    `${escapeAdvice(`\\u${finding.byte.toString(16).padStart(4, '0')}`)}`
  );
}
