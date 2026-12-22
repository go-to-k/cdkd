import type { FreshNoEchoLeaf } from './secret-redaction.js';
import { statusCodeKeyedListAt } from './secret-redaction/identity-keys.js';
import { readbackPathFor } from './secret-redaction/noecho-leaves.js';
import type { PropertyChange } from '../types/state.js';

export function isReplacementCeiling(pc: PropertyChange): boolean {
  return (
    pc.requiresReplacement &&
    (pc.inPlacePropagated === true ||
      pc.replacementPropagated === true ||
      pc.provisionalReplacement === true)
  );
}

export function keyOrderFreeJson(value: unknown): string {
  return JSON.stringify(value, (_key, node: unknown) => {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return node;
    // Null prototype, so a `__proto__` key stays an own key.
    const sorted = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(node).sort()) {
      sorted[key] = (node as Record<string, unknown>)[key];
    }
    return sorted;
  });
}

export type FreshNoEchoCeilingVerdict = 'held' | 'not-readable' | 'read-failed' | 'differs';

export type FreshNoEchoReadback =
  | { live: Record<string, unknown> }
  | { failure: 'not-readable' | 'read-failed'; denied?: ReadDenial };

/** Keep nothing else of the error: its message could echo a secret value. */
export interface ReadDenial {
  readonly action?: string;
  readonly errorClass?: string;
}

const IAM_ACTION = /^[a-z0-9-]{1,64}:[A-Za-z0-9*]{1,128}$/;
const ACTION_IN_MESSAGE = [
  /\bperform:\s*([a-z0-9-]{1,64}:[A-Za-z0-9*]{1,128})(?=\s|$|[.,;])/,
  /\ballows the ([a-z0-9-]{1,64}:[A-Za-z0-9*]{1,128}) action\b/,
];
/**
 * No bare 403: it also covers expired or invalid credentials, which fresh credentials and a re-run
 * fix.
 */
const DENIAL_CLASSES: ReadonlySet<string> = new Set([
  'AccessDenied',
  'AccessDeniedException',
  'AuthorizationError',
  'UnauthorizedOperation',
]);

export function readDenialOf(error: unknown): ReadDenial | undefined {
  try {
    const name = (error as { name?: unknown } | null)?.name;
    if (typeof name !== 'string' || !DENIAL_CLASSES.has(name)) return undefined;
    const message = (error as { message?: unknown }).message;
    let action: string | undefined;
    if (typeof message === 'string') {
      for (const pattern of ACTION_IN_MESSAGE) {
        const found = pattern.exec(message)?.[1];
        if (found !== undefined && IAM_ACTION.test(found)) {
          action = found;
          break;
        }
      }
    }
    return {
      ...(action !== undefined && { action }),
      errorClass: name,
    };
  } catch {
    return undefined;
  }
}

export function grantSentence(denied: ReadDenial): string {
  const what =
    denied.action !== undefined
      ? `the ${denied.action} permission`
      : `the read permission the provider's readback of this resource type needs`;
  return (
    `AWS denied the read${denied.errorClass !== undefined ? ` (${denied.errorClass})` : ''}, ` +
    `and re-running would be denied the same way: grant ${what} to the credentials cdkd runs ` +
    `with, then re-run`
  );
}

export function liveHoldsFreshLeaves(
  live: Record<string, unknown>,
  { resourceType, resolvedProps }: { resourceType: string; resolvedProps: Record<string, unknown> },
  key: string,
  leaves: readonly FreshNoEchoLeaf[]
): boolean {
  for (const leaf of leaves) {
    let path = leaf.path;
    // API Gateway GetMethod orders responses by code, so a positional compare could confirm two
    // swapped values.
    const index =
      resourceType === 'AWS::ApiGateway::Method'
        ? path.findIndex((part) => typeof part === 'number')
        : -1;
    if (index >= 0 && statusCodeKeyedListAt(resourceType, [key, ...path.slice(0, index)]).length) {
      const mapped = readbackPathFor(live, resolvedProps, [key, ...path], resourceType);
      if (mapped?.length !== path.length + 1) return false;
      path = mapped.slice(1);
    }
    let node: unknown = live[key];
    for (const segment of path) {
      if (typeof segment === 'number') {
        if (!Array.isArray(node) || segment >= node.length) return false;
        node = node[segment];
        continue;
      }
      if (node === null || typeof node !== 'object' || Array.isArray(node)) return false;
      if (!Object.prototype.hasOwnProperty.call(node, segment)) return false;
      node = (node as Record<string, unknown>)[segment];
    }
    if (typeof leaf.plaintext === 'string') {
      if (typeof node !== 'string' || node !== leaf.plaintext) return false;
    } else if (node === undefined || keyOrderFreeJson(node) !== keyOrderFreeJson(leaf.plaintext)) {
      return false;
    }
  }
  return true;
}

export function outputMapsEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return deepEqualValue(a, b);
}

function deepEqualValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return a === b;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEqualValue(v, b[i]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao);
  if (ak.length !== Object.keys(bo).length) return false;
  for (const k of ak) {
    if (!Object.prototype.hasOwnProperty.call(bo, k)) return false;
    if (!deepEqualValue(ao[k], bo[k])) return false;
  }
  return true;
}
