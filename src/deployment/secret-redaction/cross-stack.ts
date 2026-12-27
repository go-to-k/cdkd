import { type RecordedSecretValues } from './pairs.js';
import { MIN_NEEDLE_LENGTH, isPlainObject, isSingleDynamicReferenceToken } from './rules.js';

export interface CrossStackAssociation {
  /**
   * A whole {{resolve:...}} token, or the parent's literal frame around one (nested-stack
   * sub-floor carry).
   */
  readonly expression: string;
  readonly plaintext: string;
}

export type CrossStackAssociations = Map<string, CrossStackAssociation | symbol>;

// Keyed by the pass's secrets bag, never process-wide: keys are not region-qualified, so one key
// can name two producers.
export const crossStackAssociations = new WeakMap<RecordedSecretValues, CrossStackAssociations>();

const CONFLICTING_CROSS_STACK = Symbol('conflicting cross-stack association');

/**
 * NUL-separated but template literals can contain NUL; safety rests on poisoning colliding slots,
 * not on key uniqueness.
 */
const CROSS_STACK_KEY_SEPARATOR = '\u0000';

function literalStringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * CloudFormation splits Fn::GetAtt on the FIRST dot only (attribute names may contain dots).
 * resolveGetAtt must use this same function.
 */
export function splitGetAttStringForm(
  getAtt: string
): { logicalId: string; attributeName: string } | undefined {
  const firstDot = getAtt.indexOf('.');
  if (firstDot <= 0 || firstDot === getAtt.length - 1) return undefined;
  return { logicalId: getAtt.slice(0, firstDot), attributeName: getAtt.slice(firstDot + 1) };
}

/**
 * Writer and reader must derive the key from the raw source leaf, not resolved values; non-literal
 * parts refuse.
 */
export function crossStackSourceKey(source: Record<string, unknown>): string | undefined {
  const keys = Object.keys(source);
  if (keys.length !== 1) return undefined;
  const key = keys[0]!;

  if (key === 'Fn::ImportValue') {
    const exportName = literalStringOrUndefined(source[key]);
    if (exportName === undefined) return undefined;
    return ['Fn::ImportValue', exportName].join(CROSS_STACK_KEY_SEPARATOR);
  }

  if (key === 'Fn::GetStackOutput') {
    const args = source[key];
    if (!isPlainObject(args)) return undefined;
    const stackName = Object.hasOwn(args, 'StackName')
      ? literalStringOrUndefined(args['StackName'])
      : undefined;
    const outputName = Object.hasOwn(args, 'OutputName')
      ? literalStringOrUndefined(args['OutputName'])
      : undefined;
    if (stackName === undefined || outputName === undefined) return undefined;
    const slots: string[] = ['Fn::GetStackOutput', stackName, outputName];
    for (const optional of ['Region', 'RoleArn'] as const) {
      const raw = Object.hasOwn(args, optional) ? args[optional] : undefined;
      if (raw === undefined || raw === null) {
        slots.push('');
        continue;
      }
      const literal = literalStringOrUndefined(raw);
      if (literal === undefined) return undefined;
      slots.push(literal);
    }
    return slots.join(CROSS_STACK_KEY_SEPARATOR);
  }

  if (key === 'Fn::GetAtt') {
    const raw = source[key];
    let logicalId: string | undefined;
    let attributeName: string | undefined;
    if (typeof raw === 'string') {
      const split = splitGetAttStringForm(raw);
      if (split === undefined) return undefined;
      logicalId = split.logicalId;
      attributeName = split.attributeName;
    } else if (Array.isArray(raw) && raw.length === 2) {
      logicalId = literalStringOrUndefined(raw[0]);
      attributeName = literalStringOrUndefined(raw[1]);
    }
    if (logicalId === undefined || attributeName === undefined) return undefined;
    return ['Fn::GetAtt', logicalId, attributeName].join(CROSS_STACK_KEY_SEPARATOR);
  }

  // Key as Fn::GetAtt, since resolveSub records the bare placeholder that way; only a sole
  // placeholder unbound by the variable map qualifies.
  if (key === 'Fn::Sub') {
    const raw = source[key];
    let template: string | undefined;
    let variables: Record<string, unknown> | undefined;
    if (typeof raw === 'string') {
      template = raw;
    } else if (Array.isArray(raw) && raw.length === 2 && isPlainObject(raw[1])) {
      if (typeof raw[0] !== 'string') return undefined;
      template = raw[0];
      variables = raw[1];
    }
    if (template === undefined) return undefined;
    const only = /^\$\{(!)?([^}]*)\}$/.exec(template);
    if (only === null || only[1] === '!') return undefined;
    const varName = only[2] ?? '';
    // `in` also matches inherited keys, over-refusing relative to the writer; that is the safe
    // direction.
    if (varName in (variables ?? {})) return undefined;
    const split = splitGetAttStringForm(varName);
    if (split === undefined) return undefined;
    return ['Fn::GetAtt', split.logicalId, split.attributeName].join(CROSS_STACK_KEY_SEPARATOR);
  }

  if (key === 'Ref') {
    const parameterName = literalStringOrUndefined(source[key]);
    if (parameterName === undefined) return undefined;
    return ['Ref', parameterName].join(CROSS_STACK_KEY_SEPARATOR);
  }

  return undefined;
}

export function recordCrossStackExpression(
  secrets: RecordedSecretValues,
  key: string,
  expression: string,
  plaintext: string
): void {
  // Guards against swapped arguments, which would persist a plaintext secret as the expression.
  if (!isSingleDynamicReferenceToken(expression)) return;

  let associations = crossStackAssociations.get(secrets);
  if (associations === undefined) {
    associations = new Map();
    crossStackAssociations.set(secrets, associations);
  }
  storeAssociation(associations, key, expression, plaintext);
}

/** So an output that reads an attribute stores the spelling of that attribute's own record. */
export function carryAttributeExpressions(
  from: RecordedSecretValues,
  to: RecordedSecretValues
): void {
  for (const [key, association] of crossStackAssociations.get(from) ?? []) {
    if (typeof association === 'symbol') continue;
    if (!key.startsWith(`Fn::GetAtt${CROSS_STACK_KEY_SEPARATOR}`)) continue;
    recordCrossStackExpression(to, key, association.expression, association.plaintext);
  }
}

export function storeAssociation(
  associations: CrossStackAssociations,
  key: string,
  expression: string,
  plaintext: string
): void {
  const seen = associations.get(key);
  if (seen === undefined) {
    associations.set(key, { expression, plaintext });
    return;
  }
  if (typeof seen === 'symbol') return;
  if (seen.expression !== expression || seen.plaintext !== plaintext) {
    associations.set(key, CONFLICTING_CROSS_STACK);
  }
}

/**
 * Reads whose NoEcho value the value scan may miss (go-to-k/cdkd#9447), keyed by
 * `crossStackSourceKey`: every leaf embedding one is positioned, whatever its length.
 */
// `false`: nothing can position the read, so its value must not be served.
export function noteSubFloorNoEchoRead(
  reads: Set<string> | undefined,
  key: string | undefined
): boolean {
  if (reads === undefined || key === undefined) return false;
  reads.add(key);
  return true;
}

/** The same for a read by its key, where a `Fn::GetAtt` may compute the attribute's name. */
export function noteReadPosition(reads: Set<string> | undefined, key: string | undefined): void {
  if (!noteSubFloorNoEchoRead(reads, key)) return;
  const [kind, logicalId] = key!.split(CROSS_STACK_KEY_SEPARATOR);
  if (kind === 'Fn::GetAtt') noteSubFloorNoEchoRead(reads, subFloorAttributeOwnerKey(logicalId!));
}

/** Leaves of a NoEcho value no needle can find: text below the floor, and every number. */
export function subFloorLeavesOf(value: unknown, publicTokens: ReadonlySet<string>): string[] {
  const leaves = new Set<string>();
  const ancestors = new Set<object>();
  const walk = (node: unknown): void => {
    const text = typeof node === 'number' ? String(node) : node;
    if (typeof text === 'string') {
      const unfound = typeof node === 'number' || text.length < MIN_NEEDLE_LENGTH;
      if (text !== '' && unfound && !publicTokens.has(text)) leaves.add(text);
      return;
    }
    if (node === null || typeof node !== 'object' || ancestors.has(node)) return;
    ancestors.add(node);
    for (const child of Object.values(node)) walk(child);
    ancestors.delete(node);
  };
  walk(value);
  return [...leaves];
}

/** Stands for every attribute of `logicalId`, for a read naming its attribute by an intrinsic. */
export function subFloorAttributeOwnerKey(logicalId: string): string {
  return ['Fn::GetAtt', logicalId, ''].join(CROSS_STACK_KEY_SEPARATOR);
}

/** Stands for every read of `kind` whose name the template computes. */
export function subFloorComputedReadKey(kind: 'Fn::ImportValue' | 'Fn::GetStackOutput'): string {
  return [kind, '', ''].join(CROSS_STACK_KEY_SEPARATOR);
}

export function readsSubFloorNoEchoRead(
  source: Record<string, unknown>,
  reads: ReadonlySet<string> | undefined
): boolean {
  if (reads === undefined || reads.size === 0) return false;
  const key = crossStackSourceKey(source);
  if (key !== undefined) return reads.has(key);
  for (const kind of ['Fn::ImportValue', 'Fn::GetStackOutput'] as const) {
    if (Object.hasOwn(source, kind)) return reads.has(subFloorComputedReadKey(kind));
  }
  const getAtt = source['Fn::GetAtt'];
  return (
    Array.isArray(getAtt) &&
    typeof getAtt[0] === 'string' &&
    reads.has(subFloorAttributeOwnerKey(getAtt[0]))
  );
}
