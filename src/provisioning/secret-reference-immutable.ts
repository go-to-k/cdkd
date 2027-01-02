/**
 * The masker arm proves only secret-derived, not same value: don't use it for a key that addresses
 * writes unless AWS confirms it still names the recorded resource.
 */

import { getCreateOnlyPropertyPaths } from './create-only-properties.js';
import { ReplacementRulesRegistry } from '../analyzer/replacement-rules.js';
import { samePhysicalId } from '../deployment/replacement-name-holder/name-keys.js';
import { dynamicReferenceTokens } from '../deployment/secret-redaction.js';
import { textsBetween } from '../utils/regexp.js';
import { isSecretDerivedValue, maskerOrIdentity, type MaskerFn } from './masked-retry-logger.js';

const IDENTITY: MaskerFn = maskerOrIdentity(undefined);

export interface SecretReferenceEvidence {
  readonly resourceType: string;
  readonly key: string;
  readonly desired: unknown;
  readonly previous: unknown;
  readonly physicalName?: string | undefined;
  readonly maskSecrets?: MaskerFn | undefined;
}

export async function unchangedBehindSecretReference(
  evidence: SecretReferenceEvidence
): Promise<boolean> {
  const { resourceType, key, desired, previous, physicalName, maskSecrets } = evidence;
  if (physicalName !== undefined && physicalName !== '') {
    return (
      isSecretDerivedValue(previous, IDENTITY) &&
      typeof desired === 'string' &&
      samePhysicalId(resourceType, desired, physicalName)
    );
  }
  if (!onlySecretReferencesDiffer(desired, previous, maskSecrets)) return false;
  return await engineReplacesOnAnyChange(resourceType, key);
}

let registry: ReplacementRulesRegistry | undefined;

export async function engineReplacesOnAnyChange(
  resourceType: string,
  key: string
): Promise<boolean> {
  registry ??= new ReplacementRulesRegistry();
  if (registry.isClassified(resourceType, key)) {
    return (
      registry.conditionalReplacementVerdict(resourceType, key, undefined, undefined) ===
        undefined && registry.requiresReplacement(resourceType, key, undefined, undefined)
    );
  }
  const paths = await getCreateOnlyPropertyPaths(resourceType);
  return paths.some((path) => path.length === 1 && path[0] === key);
}

/**
 * Proves only that desired is secret-derived, not the same reference or resource: callers must
 * also prove the engine replaces on this key.
 */
export function onlySecretReferencesDiffer(
  desired: unknown,
  previous: unknown,
  maskSecrets: MaskerFn | undefined
): boolean {
  return compare(desired, previous, maskerOrIdentity(maskSecrets)) === 'references-only';
}

/** Whether `value` is `template` itself, or `template` with its references resolved to anything. */
export function resolvesTo(template: unknown, value: unknown): boolean {
  // `compare` takes only a string its masker changes, so another reference is no resolved value.
  const resolvedOnly: MaskerFn = (text) => (dynamicReferenceTokens(text).length > 0 ? text : '');
  return compare(value, template, resolvedOnly) !== 'differs';
}

type Verdict = 'equal' | 'references-only' | 'differs';

function compare(desired: unknown, previous: unknown, mask: MaskerFn): Verdict {
  if (typeof previous === 'string') {
    if (desired === previous) return 'equal';
    return resolvesReference(desired, previous, mask) ? 'references-only' : 'differs';
  }
  if (Array.isArray(previous)) {
    if (!Array.isArray(desired) || desired.length !== previous.length) return 'differs';
    return combine(previous.map((item, i) => compare(desired[i], item, mask)));
  }
  if (isPlainObject(previous)) {
    if (!isPlainObject(desired)) return 'differs';
    if (!Object.keys(desired).every((k) => Object.prototype.hasOwnProperty.call(previous, k))) {
      return 'differs';
    }
    return combine(Object.keys(previous).map((k) => compare(desired[k], previous[k], mask)));
  }
  return JSON.stringify(desired) === JSON.stringify(previous) ? 'equal' : 'differs';
}

function combine(verdicts: Verdict[]): Verdict {
  if (verdicts.includes('differs')) return 'differs';
  return verdicts.includes('references-only') ? 'references-only' : 'equal';
}

function resolvesReference(desired: unknown, previous: string, mask: MaskerFn): boolean {
  if (typeof desired !== 'string' || desired === '') return false;
  const tokens = dynamicReferenceTokens(previous);
  if (tokens.length === 0) return false;
  if (mask(desired) === desired) return false;
  const literals: string[] = [];
  let rest = previous;
  for (const token of tokens) {
    const at = rest.indexOf(token);
    literals.push(rest.slice(0, at));
    rest = rest.slice(at + token.length);
  }
  literals.push(rest);
  return textsBetween(literals, desired, { min: 0 }) !== undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
