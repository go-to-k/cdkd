import { type RecordedSecretValues } from '../pairs.js';
import { DYNAMIC_REFERENCE_INNER } from '../rules.js';
import { isRecordedSecretExpression, provenPublicValue } from '../mask-only.js';

/**
 * Shared global regex: safe with `.match`. `.exec`/`.test` advance `lastIndex` and `matchAll`
 * starts from it, so reset it to 0 when using those.
 */
export const DYNAMIC_REFERENCE_TOKEN_SCAN = new RegExp(
  `\\{\\{resolve:${DYNAMIC_REFERENCE_INNER}\\}\\}`,
  'g'
);

export function dynamicReferenceTokens(value: string): string[] {
  return value.match(DYNAMIC_REFERENCE_TOKEN_SCAN) ?? [];
}

/** The `lastIndex` reset is required: `matchAll` seeds its clone from it. */
export function dynamicReferenceSpans(value: string): Array<{ start: number; end: number }> {
  DYNAMIC_REFERENCE_TOKEN_SCAN.lastIndex = 0;
  const spans: Array<{ start: number; end: number }> = [];
  for (const match of value.matchAll(DYNAMIC_REFERENCE_TOKEN_SCAN)) {
    spans.push({ start: match.index, end: match.index + match[0].length });
  }
  return spans;
}

/**
 * A public `String` ssm value stays resolved. With no secrets map, absence of a record proves
 * nothing: refuse unless proven public.
 */
export function mixedLeafMayCarryPublicReference(
  source: string,
  secrets: RecordedSecretValues,
  readback: string
): boolean {
  if (secrets.size === 0) return mixedLeafProvenPublic(source, secrets, readback);
  return dynamicReferenceTokens(source).some(
    (token) => token.startsWith('{{resolve:ssm:') && !isRecordedSecretExpression(token)
  );
}

/**
 * EVERY token needs a proof and the readback must EQUAL the substituted source: a parameter's type
 * may have changed since deploy.
 */
function mixedLeafProvenPublic(
  source: string,
  secrets: RecordedSecretValues,
  readback: string
): boolean {
  const tokens = dynamicReferenceTokens(source);
  if (tokens.length === 0) return false;
  const values = new Map<string, string>();
  for (const token of tokens) {
    if (!token.startsWith('{{resolve:ssm:')) return false;
    const value = provenPublicValue(secrets, token);
    if (value === undefined) return false;
    values.set(token, value);
  }
  DYNAMIC_REFERENCE_TOKEN_SCAN.lastIndex = 0;
  const expected = source.replace(DYNAMIC_REFERENCE_TOKEN_SCAN, (token) => values.get(token)!);
  return expected === readback;
}
