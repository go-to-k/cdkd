import { dynamicReferenceTokens } from '../../../deployment/secret-redaction.js';
import { opensDynamicReferenceTo } from '../../../deployment/secret-redaction/recorded-secrecy.js';

const classifiedTokens = new WeakMap<ReadonlySet<string>, Map<string, Promise<unknown>>>();

/**
 * A parameter or a mapping passes a plain `ssm` token on as text: `lookUp` adds one that names a
 * `SecureString` to `secretTokens`.
 */
export async function classifyPassedSsmTokens(
  resolved: unknown,
  secretTokens: ReadonlySet<string>,
  lookUp: (token: string) => Promise<unknown>
): Promise<void> {
  if (resolved !== null && typeof resolved === 'object') {
    for (const item of Object.values(resolved)) {
      await classifyPassedSsmTokens(item, secretTokens, lookUp);
    }
    return;
  }
  if (typeof resolved !== 'string') return;
  let seen = classifiedTokens.get(secretTokens);
  if (seen === undefined) classifiedTokens.set(secretTokens, (seen = new Map()));
  for (const token of dynamicReferenceTokens(resolved)) {
    if (secretTokens.has(token) || !opensDynamicReferenceTo(token, 'ssm')) continue;
    if (!seen.has(token)) {
      seen.set(
        token,
        lookUp(token).catch(() => undefined)
      );
    }
    await seen.get(token);
  }
}
