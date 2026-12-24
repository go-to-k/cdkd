import { OWNER_VERSION_ATTRS } from '../../analyzer/diff-calculator/moved-attr-lifetime.js';
import type { ResourceState } from '../../types/state.js';
import { identityText, isUsableIdentityValue } from '../recorded-identity-attributes.js';

type Bag = Readonly<Record<string, unknown>>;

const isBag = (value: unknown): value is Bag =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The attributes of a reverted resource, still naming the versions its readers hold. */
export function keepVersionsReadersHold(
  resourceType: string,
  before: Bag | null | undefined,
  after: Record<string, unknown>
): Record<string, unknown> {
  if (!Object.hasOwn(OWNER_VERSION_ATTRS, resourceType) || !isBag(before)) return after;
  let kept = after;
  for (const attribute of OWNER_VERSION_ATTRS[resourceType]!) {
    // A record holds a dotted attribute flat, nested, or both.
    kept = withHeldAt(before, kept, [attribute]);
    if (attribute.includes('.')) kept = withHeldAt(before, kept, attribute.split('.'));
  }
  return kept;
}

function withHeldAt(
  before: Bag,
  after: Record<string, unknown>,
  path: readonly string[]
): Record<string, unknown> {
  const [key, ...rest] = path as [string, ...string[]];
  if (!Object.hasOwn(before, key) || !Object.hasOwn(after, key)) return after;
  const held = before[key];
  const now = after[key];
  if (rest.length > 0) {
    if (!isBag(held) || !isBag(now)) return after;
    const next = withHeldAt(held, now, rest);
    return next === now ? after : { ...after, [key]: next };
  }
  return held === now || !isUsableIdentityValue(identityText(held))
    ? after
    : { ...after, [key]: held };
}

/** False when the earlier record describes another copy, whose version numbers mean nothing here. */
export const isSameCopy = (before: ResourceState, reverted: ResourceState): boolean =>
  before.physicalId === reverted.physicalId;
