import { dynamicReferenceTokens } from '../../../deployment/secret-redaction.js';
import { opensDynamicReferenceTo } from '../../../deployment/secret-redaction/recorded-secrecy.js';

const classifiedTokens = new WeakMap<ReadonlySet<string>, Map<string, Promise<unknown>>>();

/**
 * `value` resolved. A parameter or a mapping passes a plain `ssm` token on as text: `resolve` adds one that names a
 * `SecureString` to `secretTokens`.
 */
export async function classifyPassedSsmTokens(
  value: unknown,
  secretTokens: ReadonlySet<string>,
  /** The parameters and mappings: a token from elsewhere, as an import, is only text. */
  passing: readonly unknown[],
  resolve: (value: unknown) => Promise<unknown>
): Promise<unknown> {
  const resolved = await resolve(value);
  await classifyTokensOf(resolved, secretTokens, passing, resolve);
  return resolved;
}

async function classifyTokensOf(
  resolved: unknown,
  secretTokens: ReadonlySet<string>,
  passing: readonly unknown[],
  lookUp: (token: string) => Promise<unknown>
): Promise<void> {
  if (resolved !== null && typeof resolved === 'object') {
    for (const item of Object.values(resolved)) {
      await classifyTokensOf(item, secretTokens, passing, lookUp);
    }
    return;
  }
  if (typeof resolved !== 'string') return;
  let seen = classifiedTokens.get(secretTokens);
  if (seen === undefined) classifiedTokens.set(secretTokens, (seen = new Map()));
  for (const token of dynamicReferenceTokens(resolved)) {
    if (secretTokens.has(token) || !opensDynamicReferenceTo(token, 'ssm')) continue;
    if (!passing.some((from) => holdsText(from, token))) continue;
    if (!seen.has(token)) {
      seen.set(
        token,
        lookUp(token).catch(() => undefined)
      );
    }
    await seen.get(token);
  }
}

function holdsText(node: unknown, text: string): boolean {
  if (typeof node === 'string') return node.includes(text);
  return (
    node !== null &&
    typeof node === 'object' &&
    Object.values(node).some((item) => holdsText(item, text))
  );
}
