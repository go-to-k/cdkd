import { inspect } from 'node:util';
import {
  ARGV_VALUE_TOKEN_RE,
  REDACTED_ARGV_VALUE,
  redactDockerArgvValues,
} from './argv-redaction.js';

/** Import from ../docker-cmd.js, not from here. */

/**
 * execFile puts the whole command line into err.message: every execFile-derived docker failure
 * text must be redacted.
 */
export function redactDockerArgvInText(text: string, args?: readonly string[]): string {
  let out = text;
  if (args && args.length > 0) {
    const maskedArgs = redactDockerArgvValues(args);
    const raw = args.join(' ');
    const masked = maskedArgs.join(' ');
    if (masked !== raw) out = out.split(raw).join(masked);
    // Node's spawn refusal quotes a single argv element with control chars escaped, so match the
    // escaped form too.
    for (let i = 0; i < args.length; i++) {
      const rawArg = args[i]!;
      const maskedArg = maskedArgs[i]!;
      if (maskedArg === rawArg) continue;
      if (!isSubstitutableToken(rawArg)) continue;
      out = out.split(rawArg).join(maskedArg);
      const escapedRaw = nodeQuotedRendering(rawArg);
      const escapedMasked = nodeQuotedRendering(maskedArg);
      if (escapedRaw !== undefined && escapedMasked !== undefined && escapedRaw !== rawArg) {
        out = out.split(escapedRaw).join(escapedMasked);
      }
    }
    out = repairSpawnRefusal(out, args, maskedArgs);
  }
  return out.replace(
    ARGV_VALUE_TOKEN_RE,
    (_match, lead: string, flag: string, gap: string, key: string) =>
      `${lead}${flag}${gap}${key}=${REDACTED_ARGV_VALUE}`
  );
}

/**
 * Shorter values are not substituted as bare tokens: a needle like '=1' would rewrite unrelated
 * text.
 */
const MIN_SUBSTITUTABLE_VALUE_LENGTH = 4;

function isSubstitutableToken(arg: string): boolean {
  const eqIdx = arg.indexOf('=');
  if (eqIdx < 0) return false;
  return arg.length - eqIdx - 1 >= MIN_SUBSTITUTABLE_VALUE_LENGTH;
}

/** Use util.inspect, as Node does; a hand-rolled escaper misses cases and leaks the value. */
function nodeQuotedRendering(value: string): string | undefined {
  const rendered = inspect(value);
  const quote = rendered[0];
  if (quote === undefined || !`'"\``.includes(quote)) return undefined;
  if (rendered.length < 2 || !rendered.endsWith(quote)) return undefined;
  const inner = rendered.slice(1, -1);
  return inner.includes(`${quote} +`) ? undefined : inner;
}

/** Do not anchor at ^: the refusal can appear anywhere. Tied to Node's exact wording. */
const SPAWN_REFUSAL_RE = /The argument 'args\[(\d+)\]'[^']*?Received /g;

/**
 * Node truncates, so the last chunk may be unterminated. Allow at most one newline in a separator
 * and none in a chunk, or later diagnostics are swallowed.
 */
const QUOTED_CHUNK = String.raw`'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|\`(?:[^\`\\\n]|\\.)*\``;
const OPEN_CHUNK = String.raw`['"\`](?:[^\\\n]|\\.)*`;
const CHUNK_SEPARATOR = String.raw`[^\S\n]*\+[^\S\n]*\n?[^\S\n]*`;
const QUOTED_ELEMENT_RE = new RegExp(
  `^(?:(?:${QUOTED_CHUNK})(?:${CHUNK_SEPARATOR}(?:${QUOTED_CHUNK}))*` +
    `(?:${CHUNK_SEPARATOR}(?:${OPEN_CHUNK}))?|(?:${OPEN_CHUNK}))`
);

function repairSpawnRefusal(
  text: string,
  args: readonly string[],
  maskedArgs: readonly string[]
): string {
  const scanner = new RegExp(SPAWN_REFUSAL_RE.source, 'g');
  let out = '';
  let cursor = 0;
  for (let match = scanner.exec(text); match !== null; match = scanner.exec(text)) {
    if (match.index < cursor) continue;
    const index = Number(match[1]);
    const rawArg = args[index];
    const maskedArg = maskedArgs[index];
    if (rawArg !== undefined && maskedArg === rawArg) continue;
    const clauseEnd = match.index + match[0].length;
    const quoted = QUOTED_ELEMENT_RE.exec(text.slice(clauseEnd));
    // No quote means this is not Node's clause (e.g. a lookalike in an env key): skip it, never
    // delete to end of string.
    if (quoted === null) continue;
    // An unresolvable index fails closed: the quoted element is masked.
    const replacement = maskedArg === undefined ? `'${REDACTED_ARGV_VALUE}'` : inspect(maskedArg);
    out += text.slice(cursor, clauseEnd) + replacement;
    cursor = clauseEnd + quoted[0].length;
    scanner.lastIndex = cursor;
  }
  return out + text.slice(cursor);
}
