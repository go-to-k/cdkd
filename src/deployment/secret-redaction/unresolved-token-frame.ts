import { type RecordedSecretValues } from './pairs.js';
import { dynamicReferenceSpans } from './redact-path.js';

/**
 * A wildcard span that even intersects a resolved plaintext refuses the leaf: the wildcard would
 * swallow part of a secret.
 */
export function liveMatchesUnresolvedTokenFrame(
  send: string,
  live: string,
  unresolvedTokens: ReadonlySet<string>,
  secrets: RecordedSecretValues
): boolean {
  const wildcards = dynamicReferenceSpans(send).filter((span) =>
    unresolvedTokens.has(send.slice(span.start, span.end))
  );
  if (wildcards.length === 0) return false;
  if (wildcardOverlapsResolvedPlaintext(send, wildcards, secrets)) return false;
  const literals: string[] = [];
  let at = 0;
  for (const span of wildcards) {
    literals.push(send.slice(at, span.start));
    at = span.end;
  }
  literals.push(send.slice(at));
  const first = literals[0]!;
  const last = literals[literals.length - 1]!;
  if (live.length < first.length + last.length) return false;
  if (!live.startsWith(first) || !live.endsWith(last)) return false;
  let pos = first.length;
  const end = live.length - last.length;
  for (let i = 1; i < literals.length - 1; i++) {
    const literal = literals[i]!;
    const found = live.indexOf(literal, pos);
    if (found < 0 || found + literal.length > end) return false;
    pos = found + literal.length;
  }
  return true;
}

function wildcardOverlapsResolvedPlaintext(
  send: string,
  wildcards: ReadonlyArray<{ start: number; end: number }>,
  secrets: RecordedSecretValues
): boolean {
  for (const plaintext of secrets.keys()) {
    if (plaintext === '') continue;
    for (let from = send.indexOf(plaintext); from >= 0; from = send.indexOf(plaintext, from + 1)) {
      const to = from + plaintext.length;
      if (wildcards.some((span) => span.start < to && from < span.end)) return true;
    }
  }
  return false;
}
