import { AsyncLocalStorage } from 'node:async_hooks';
import { isPlainObject } from './rules.js';
import { holdsSecretCut } from './holds-split.js';
import { cutSecretParameters, markCutSecretParameter } from './nested-stack/parameter-tables.js';
import type { RecordedSecretValues } from '../secret-redaction.js';

/**
 * Display only: the stack's parameters its parent fed a piece an `Fn::Split` cut from a secret, or
 * text embedding one below the floor. Never evidence for a redaction gate or a bag hand-on: those
 * move persisted state.
 */
const scope = new AsyncLocalStorage<ReadonlySet<string>>();

const NONE: ReadonlySet<string> = Object.freeze(new Set<string>());

/** Replaces the outer stack's names: each stack's parameters are its own namespace. */
export function withCutParameters<T>(names: ReadonlySet<string> | undefined, run: () => T): T {
  return scope.run(names ?? NONE, run);
}

/** Binds a callback to the names in scope where it is made: run later, or from a child, it still resolves this stack's nodes. */
export function inOuterCutScope<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const outer = cutParametersInScope();
  return (...args) => scope.run(outer, () => fn(...args));
}

export function cutParametersInScope(): ReadonlySet<string> {
  return scope.getStore() ?? NONE;
}

/** The row's own marks, apart from the inherited ones its bag also holds: another namespace. */
const handedOn = new WeakMap<RecordedSecretValues, Set<string>>();

/** Marks the child parameters a nested row feeds a cut piece. */
export function markRowCutParameters(
  rowSecrets: RecordedSecretValues,
  names: ReadonlySet<string> | undefined
): void {
  if (names === undefined) return;
  let own = handedOn.get(rowSecrets);
  if (own === undefined) {
    own = new Set();
    handedOn.set(rowSecrets, own);
  }
  for (const name of names) {
    markCutSecretParameter(rowSecrets, name);
    own.add(name);
  }
}

/** What a nested row marked: the names its child stack runs under. */
export function handedOnCutParameters(
  rowSecrets: RecordedSecretValues | undefined
): ReadonlySet<string> | undefined {
  const names = rowSecrets === undefined ? undefined : handedOn.get(rowSecrets);
  return names === undefined || names.size === 0 ? undefined : new Set(names);
}

/** Cut from a secret by `Fn::Split`, embedding one below the floor, or reading a parameter that was. */
export function feedsCutSecret(sourceLeaf: unknown, secrets?: RecordedSecretValues): boolean {
  if (holdsSecretCut(sourceLeaf)) return true;
  const marked = secrets === undefined ? undefined : cutSecretParameters.get(secrets);
  const inScope = cutParametersInScope();
  const isCut = (name: string): boolean => marked?.has(name) === true || inScope.has(name);
  if ((marked?.size ?? 0) === 0 && inScope.size === 0) return false;
  const reads = (node: unknown, depth: number): boolean => {
    if (depth > 64) return true;
    if (Array.isArray(node)) return node.some((item) => reads(item, depth + 1));
    if (!isPlainObject(node)) return false;
    return Object.entries(node).some(([key, inner]) => {
      if (key === 'Ref' && typeof inner === 'string' && isCut(inner)) return true;
      if (key === 'Fn::Sub') {
        const text =
          typeof inner === 'string' ? inner : Array.isArray(inner) ? inner[0] : undefined;
        if (typeof text === 'string') {
          for (const match of text.matchAll(/\$\{([^}!][^}]*)\}/g)) {
            if (isCut(match[1]!.split('.')[0]!)) return true;
          }
        }
      }
      return reads(inner, depth + 1);
    });
  };
  return reads(sourceLeaf, 0);
}

/**
 * The child parameters a nested row's `Parameters` feeds a cut piece. A whole-block intrinsic
 * (`Fn::If`) names no parameter of its own, so a cut anywhere in it marks every one it resolved to.
 */
export function cutParametersFedBy(
  sourceParameters: unknown,
  resolvedNames: Iterable<string>,
  secrets?: RecordedSecretValues
): ReadonlySet<string> | undefined {
  if (!isPlainObject(sourceParameters)) return undefined;
  const names = new Set<string>();
  if (Object.keys(sourceParameters).some((key) => key === 'Ref' || key.startsWith('Fn::'))) {
    if (feedsCutSecret(sourceParameters, secrets))
      for (const name of resolvedNames) names.add(name);
  } else {
    for (const [name, leaf] of Object.entries(sourceParameters)) {
      if (feedsCutSecret(leaf, secrets)) names.add(name);
    }
  }
  return names.size === 0 ? undefined : names;
}
