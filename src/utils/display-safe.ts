/** Leaf module: import nothing from cdkd. */

import { createHash } from 'node:crypto';

export const UNRENDERABLE = '<unrenderable>';

/** String() throws on a parsed {"toString": null}; a display helper must never throw. */
function toDisplayText(value: unknown): string {
  if (value === undefined || value === null) return '';
  try {
    return String(value);
  } catch {
    // This fallback can throw too (toStringTag getter, Proxy trap).
    try {
      return Object.prototype.toString.call(value);
    } catch {
      return UNRENDERABLE;
    }
  }
}

function sanitizeAsciiOnly(text: string): string {
  return text.replace(/[^ -~]/g, ' ').trim();
}

export function displaySafe(value: unknown, opts?: { asciiOnly?: boolean }): string {
  // Absent must render as '', not 'undefined': callers test emptiness to detect a missing value.
  const text = toDisplayText(value);
  if (text === '') return '';
  if (opts?.asciiOnly) return sanitizeAsciiOnly(text);
  return text
    .replace(
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
      ' '
    )
    .trim();
}

/** The replacer must leave raw \n alone: in JSON.stringify output it is always layout. */
const JSON_PAYLOAD_ESCAPED = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * Every --json stdout payload goes through this; it escapes rather than strips, so parsed values
 * stay identical.
 */
export function stringifyJsonPayload(value: object): string {
  return JSON.stringify(value, null, 2).replace(JSON_PAYLOAD_ESCAPED, escapePayloadMatch);
}

function escapePayloadMatch(match: string): string {
  if (match === '\n') return match;
  let out = '';
  for (let i = 0; i < match.length; i++) {
    out += `\\u${match.charCodeAt(i).toString(16).padStart(4, '0')}`;
  }
  return out;
}

export function stringifyJsonLine(value: object): string {
  return JSON.stringify(value).replace(JSON_PAYLOAD_ESCAPED, escapePayloadMatch);
}

/**
 * Must cover every SGR cdkd emits. A foreign SGR becomes a reset, not nothing, so its colour
 * cannot bleed into later lines.
 */
// eslint-disable-next-line no-control-regex
const OWN_SGR = /^\x1b\[(?:0|1|2|3[1-6]|90)m$/;
const SGR_RESET = '\x1b[0m';
const CSI = String.raw`\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]`;
const OSC = String.raw`\x1b\][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)`;
const CONTROL_EXCEPT_NEWLINE_AND_TAB = String.raw`[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]`;
const TERMINAL_UNSAFE = new RegExp(`${CSI}|${CONTROL_EXCEPT_NEWLINE_AND_TAB}`, 'g');
/** Not global, so .test carries no lastIndex between calls. */
export const SAFE_MSG_ALTERED_CHAR = new RegExp(`${CONTROL_EXCEPT_NEWLINE_AND_TAB}|[\\t\\n]`);
const TERMINAL_UNSAFE_OR_LINE_BREAK = new RegExp(
  `${CSI}|${OSC}|${CONTROL_EXCEPT_NEWLINE_AND_TAB}|[\\t\\n]`,
  'g'
);

function replaceUnsafe(text: string, pattern: RegExp): string {
  return text.replace(pattern, (match) => {
    if (match.length === 1) return ' ';
    if (OWN_SGR.test(match)) return match;
    return match.endsWith('m') ? SGR_RESET : '';
  });
}

export function terminalSafe(text: string): string {
  return replaceUnsafe(text, TERMINAL_UNSAFE);
}

class AsIsMessage {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}

export function safeMsg(strings: TemplateStringsArray, ...values: unknown[]): string {
  let out = strings[0] ?? '';
  values.forEach((value, i) => {
    out +=
      (value instanceof AsIsMessage
        ? value.text
        : replaceUnsafe(toDisplayText(value), TERMINAL_UNSAFE_OR_LINE_BREAK)) + strings[i + 1];
  });
  return out;
}

/**
 * Only for embedded error messages (never ids or names); a caller that masks the message must do
 * so before wrapping.
 */
export function asIsMessage(text: string): AsIsMessage {
  return new AsIsMessage(text);
}

export function truncateCodePoints(
  text: string,
  maxCodePoints: number
): { text: string; truncated: boolean } {
  const codePoints = Array.from(text);
  if (codePoints.length <= maxCodePoints) return { text, truncated: false };
  return { text: codePoints.slice(0, maxCodePoints).join(''), truncated: true };
}

export const IDENT_MAX_CODE_POINTS = 255;

/**
 * State stack names exceed CloudFormation's 128: nested stacks append ~LogicalId per level. Also
 * caps Stage paths.
 */
export const STACK_REF_MAX_CODE_POINTS = 128 + 4 * (1 + IDENT_MAX_CODE_POINTS);

/** Fixed ARN segments (27) + longest partition, aws-us-gov (10) + role path (512) + role name (64). */
export const ROLE_ARN_MAX_CODE_POINTS = 27 + 10 + 512 + 64;

/** AWS caps an ARN at 2048; an SSM parameter name alone can reach 1011. */
export const SECRET_REF_MAX_CODE_POINTS = 2048;

/**
 * AWS error text can echo a submitted value verbatim, so it needs a cap; generous because the
 * message is the diagnosis.
 */
export const AWS_MESSAGE_MAX_CODE_POINTS = 4096;

export function displayAwsMessage(value: unknown): string {
  const sanitized = displaySafe(value);
  const { text, truncated } = truncateCodePoints(sanitized, AWS_MESSAGE_MAX_CODE_POINTS);
  if (!truncated) return text;
  const withheld = Array.from(sanitized).length - Array.from(text).length;
  return `${text} ${cutMarker(withheld)}`;
}

/**
 * 128 bits: both compared values can be attacker-chosen, so a short digest prefix is cheap to
 * collide.
 */
const CUT_DIGEST_HEX_CHARS = 32;

/**
 * The digest is a brute-force oracle: pass digestOf only for identifiers or already-masked text,
 * never free-form. It must have no lone surrogates.
 */
export function cutMarker(withheld: number, digestOf?: string): string {
  const digest =
    digestOf === undefined
      ? ''
      : `, tail sha256:${createHash('sha256').update(digestOf).digest('hex').slice(0, CUT_DIGEST_HEX_CHARS)}`;
  return `[cut: ${withheld} more characters withheld${digest}]`;
}

/**
 * No space, bracket or quote, so a plain value cannot forge an annotation. ',' stays: IAM role
 * names allow it.
 */
const PLAIN_IDENT = /^[A-Za-z0-9:_@./+=,~-]+$/;

export function displayIdent(
  value: unknown,
  opts?: { maxCodePoints?: number; listMember?: boolean }
): string {
  // Read the input once: a non-deterministic toString could otherwise slip a padded value past the
  // altered check.
  const raw = toDisplayText(value);
  if (raw === '') return UNRENDERABLE;
  const clean = sanitizeAsciiOnly(raw);
  if (!clean) return UNRENDERABLE;
  const requested = opts?.maxCodePoints ?? IDENT_MAX_CODE_POINTS;
  const cap = Number.isFinite(requested)
    ? Math.max(1, Math.floor(requested))
    : IDENT_MAX_CODE_POINTS;
  const { text, truncated } = truncateCodePoints(clean, cap);
  // The altered check is required: sanitizing trims, so a padded value would otherwise pass
  // PLAIN_IDENT and print like the genuine one.
  const altered = clean !== raw;
  const plain = PLAIN_IDENT.test(text) && !(opts?.listMember === true && text.includes(','));
  const shown = !altered && plain ? text : JSON.stringify(text);
  return truncated
    ? `${shown} ${cutMarker(clean.length - text.length, clean.slice(text.length))}`
    : shown;
}

export function displayStackName(value: unknown): string {
  return displayIdent(value, { maxCodePoints: STACK_REF_MAX_CODE_POINTS });
}

export function plainIdentOr(
  value: string,
  description: string,
  opts?: { maxCodePoints?: number }
): string {
  return isPlainIdent(value, opts) ? value : description;
}

export function isPlainIdent(value: string, opts?: { maxCodePoints?: number }): boolean {
  return !/\s/.test(value) && displayIdent(value, opts) === value;
}

/**
 * Leading char must be alphanumeric (~ expands, - is an option). '=' stays out: ~ also expands
 * after it.
 */
const PASTEABLE_STATE_IDENT = /^[A-Za-z0-9][A-Za-z0-9~_.-]*$/;

/** Do not shell-quote instead: a quoted '--flag=x' is still parsed as an option. */
export function isPasteableIdent(value: string): boolean {
  if (!PASTEABLE_STATE_IDENT.test(value)) return false;
  return displayIdent(value, { maxCodePoints: STACK_REF_MAX_CODE_POINTS }) === value;
}
