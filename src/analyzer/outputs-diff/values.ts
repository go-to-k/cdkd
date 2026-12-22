import type { CloudFormationTemplate } from '../../types/resource.js';
import { INTRINSIC_KEYS } from '../diff-calculator.js';
import {
  DYNAMIC_REFERENCE_TOKEN_SCAN,
  dynamicReferenceTokens,
  WHOLE_DYNAMIC_REFERENCE_PATTERN,
  type RecordedSecretValues,
} from '../../deployment/secret-redaction.js';
import { isSecretBearingReferenceString as isSecretDynamicReference } from '../../deployment/no-change-outputs-merge.js';
import { keepsSecretReferenceToken } from '../../deployment/intrinsic-resolver/context.js';

/** One span from first to last token: with several tokens the split between secrets is ambiguous. */
export function secretSpanInStoredKey(key: string, exportName: string): string | undefined {
  const tokens = dynamicReferenceTokens(exportName);
  const first = tokens[0];
  const last = tokens[tokens.length - 1];
  if (first === undefined || last === undefined) return undefined;
  const prefix = exportName.slice(0, exportName.indexOf(first));
  const suffix = exportName.slice(exportName.lastIndexOf(last) + last.length);
  if (key.length <= prefix.length + suffix.length) return undefined;
  if (!key.startsWith(prefix) || !key.endsWith(suffix)) return undefined;
  return key.slice(prefix.length, key.length - suffix.length);
}

const SUSPECTED_PLAINTEXT_EXPRESSION = '<stored output value withheld as possible plaintext>';

export function addStringLeaves(value: unknown, into: RecordedSecretValues): void {
  if (typeof value === 'string') {
    if (value.length > 0) into.set(value, SUSPECTED_PLAINTEXT_EXPRESSION);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const member of Object.values(value as Record<string, unknown>)) {
    addStringLeaves(member, into);
  }
}

/**
 * `Fn::Sub` keeps `${X}` on a miss. Test only Sub-sourced values: IAM and shell text hold literal
 * `${...}`.
 */
const UNSUBSTITUTED_SUB_PLACEHOLDER = /\$\{[^}]*\}/;

/**
 * The diff resolver can return `undefined` or a bare `AWS::NoValue` symbol without throwing; check
 * deeply.
 */
export function isUnresolvedValue(value: unknown, sourceUsedSub: boolean): boolean {
  if (value === undefined) return true;
  if (typeof value === 'symbol') return true;
  if (typeof value === 'string') {
    return sourceUsedSub && UNSUBSTITUTED_SUB_PLACEHOLDER.test(value);
  }
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((v) => isUnresolvedValue(v, sourceUsedSub));
  const keys = Object.keys(value as Record<string, unknown>);
  if (keys.length === 1 && INTRINSIC_KEYS.has(keys[0]!)) return true;
  return Object.values(value as Record<string, unknown>).some((v) =>
    isUnresolvedValue(v, sourceUsedSub)
  );
}

export function templateUsesSub(templateValue: unknown): boolean {
  if (templateValue === null || typeof templateValue !== 'object') return false;
  if (Array.isArray(templateValue)) return templateValue.some(templateUsesSub);
  const record = templateValue as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(record, 'Fn::Sub')) return true;
  return Object.values(record).some(templateUsesSub);
}

export function holdsPlainSsmToken(value: string): boolean {
  return dynamicReferenceTokens(value).some((token) => {
    const parts = token.slice('{{resolve:'.length, -'}}'.length).split(':');
    return parts[0] === 'ssm' && parts.length >= 2;
  });
}

export function isWholeSecretReferenceToken(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    WHOLE_DYNAMIC_REFERENCE_PATTERN.test(value) &&
    keepsSecretReferenceToken(value)
  );
}

/** `split` leaves the shared global pattern's `lastIndex` untouched, unlike `.exec` / `.test`. */
function literalPartsAroundTokens(text: string): string[] {
  return text.split(DYNAMIC_REFERENCE_TOKEN_SCAN);
}

/**
 * A token substring is not enough: a plaintext may sit beside it, so literal parts around tokens
 * must match.
 */
export function storedSecretTokenIsExpression(stored: string, desired: unknown): boolean {
  if (!keepsSecretReferenceToken(stored)) return false;
  if (isWholeSecretReferenceToken(stored)) {
    return typeof desired !== 'string' || isWholeSecretReferenceToken(desired);
  }
  if (typeof desired !== 'string') return false;
  const storedParts = literalPartsAroundTokens(stored);
  const desiredParts = literalPartsAroundTokens(desired);
  return (
    storedParts.length === desiredParts.length &&
    storedParts.every((part, index) => part === desiredParts[index])
  );
}

/** Surviving-token matching is sound only on resolved or stored text, never on raw template text. */
function isSecretReferenceText(value: string): boolean {
  return isSecretDynamicReference(value) || keepsSecretReferenceToken(value);
}

export function containsSecretReferenceText(value: unknown): boolean {
  if (typeof value === 'string') return isSecretReferenceText(value);
  if (Array.isArray(value)) return value.some(containsSecretReferenceText);
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(containsSecretReferenceText);
  }
  return false;
}

export function containsSecretDynamicReference(value: unknown): boolean {
  if (typeof value === 'string') return isSecretDynamicReference(value);
  if (Array.isArray(value)) return value.some(containsSecretDynamicReference);
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(containsSecretDynamicReference);
  }
  return false;
}

export function templateHasSecretDynamicReference(template: CloudFormationTemplate): boolean {
  return containsSecretDynamicReference(template);
}

/**
 * Don't test for `Conditions` merely existing: CDK adds `CDKMetadataAvailable` to every
 * env-agnostic stack.
 */
export function templateLetsConditionsReachOutputs(template: CloudFormationTemplate): boolean {
  for (const output of Object.values(template.Outputs ?? {})) {
    if (output.Condition !== undefined) return true;
  }
  return Object.entries(template).some(
    ([section, value]) =>
      section !== 'Resources' && section !== 'Conditions' && readsConditionVerdict(value)
  );
}

function readsConditionVerdict(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(readsConditionVerdict);
  const record = value as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(record, 'Fn::If')) return true;
  const keys = Object.keys(record);
  if (keys.length === 1 && keys[0] === 'Condition') return true;
  return Object.values(record).some(readsConditionVerdict);
}

export function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return a === b;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => valuesEqual(v, b[i]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao);
  if (ak.length !== Object.keys(bo).length) return false;
  for (const k of ak) {
    if (!Object.prototype.hasOwnProperty.call(bo, k)) return false;
    if (!valuesEqual(ao[k], bo[k])) return false;
  }
  return true;
}
