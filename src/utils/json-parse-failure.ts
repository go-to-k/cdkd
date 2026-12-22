/**
 * V8 parse errors quote the input, which may hold secrets: never put `err.message` in a thrown
 * message or `cause`.
 */
import { describeAwsFailure } from './aws-failure-text.js';
import { displaySafe, UNRENDERABLE } from './display-safe.js';

export function describeJsonParseFailure(err: unknown, bytes: number): string {
  const raw = describeAwsFailure(err).detail;
  // Anchored at the end: the quoted body can itself contain `at position N`.
  const at = / (?:in|after) JSON at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(raw);
  const where = at ? ` at code-unit position ${at[1]}` : '';
  return `invalid JSON${where}; ${bytes} byte(s) read`;
}

export function utf8ByteLength(body: string): number {
  return Buffer.byteLength(body, 'utf8');
}

/** `debug` only: the text still quotes the body. */
export function parseFailureDebugDetail(err: unknown): string {
  return displaySafe(describeAwsFailure(err).detail, { asciiOnly: true }) || UNRENDERABLE;
}

export function jsonParseFailureStandIn(err: unknown, bytes: number): SyntaxError {
  return new SyntaxError(describeJsonParseFailure(err, bytes));
}

export function parseJsonNamingNoBody(
  body: string,
  subject: string,
  debug: (line: string) => void
): unknown {
  try {
    return JSON.parse(body);
  } catch (err) {
    debug(`${subject} failed to parse: ${parseFailureDebugDetail(err)}`);
    throw new Error(
      `${subject} is not valid JSON: ${describeJsonParseFailure(err, utf8ByteLength(body))}`
    );
  }
}
