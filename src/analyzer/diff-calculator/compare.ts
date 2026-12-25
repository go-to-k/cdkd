import type { TemplateResource } from '../../types/resource.js';
import type { PropertyChange, AttributeChange, ResourceState } from '../../types/state.js';
import type { ReplacementSiblings } from '../replacement-rules.js';
import { namesSameCreateTimeValue } from '../replacement-rules/declared-defaults.js';
import { getCreateOnlyPropertyPaths } from '../../provisioning/create-only-properties.js';
import {
  createOnlyPathsChangeReplaces,
  handVerdictReplacesOnRemoval,
  isRemoval,
  removalMeasuredToReplace,
  switchedOffReplacingMember,
} from '../replacement-rules/removal-arm.js';
import { AWS_NO_VALUE } from '../../deployment/intrinsic-function-resolver.js';
import {
  intrinsicKey,
  isPlainObject,
} from '../../deployment/masked-property-fingerprints/input-walk.js';
import { valueMentionsDynamicReference } from '../../deployment/secret-redaction/recorded-secrecy.js';
import { maskerOrIdentity, type MaskerFn } from '../../provisioning/masked-retry-logger.js';
import { safeMsg } from '../../utils/display-safe.js';
import { DiffCalculator } from '../diff-calculator.js';
import { type IntrinsicResolveFn, replacementSidesForLog } from './shared.js';

export interface MemberResolution {
  /** Verdicts the run cannot move: an `Fn::If` on any other is one member. */
  conditions: Readonly<Record<string, boolean>>;
  /**
   * Whether to look up the map members after one that does not resolve. A deploy must not:
   * resolving the property whole stops there. List items it resolves together, each on its own.
   */
  lookUpAfterFailure: boolean;
}

/** How a property holding a piece of a secret, which a comparison cannot take out, is resolved. */
export interface MemberwiseResolution {
  keys: ReadonlySet<string>;
  members: MemberResolution | undefined;
  /** Filled with the keys of which a member did not resolve. */
  incomplete: Set<string>;
}

export async function resolveBestEffort(
  this: DiffCalculator,
  properties: Record<string, unknown>,
  resolveFn: IntrinsicResolveFn,
  memberwise?: MemberwiseResolution
): Promise<Record<string, unknown>> {
  const resolved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(properties)) {
    const piece = memberwise?.keys.has(key) === true && holdsSecretPiece(value);
    if (piece && memberwise.members !== undefined) {
      const how = { ...memberwise.members, failed: false };
      const members = await resolveMembers(value, resolveFn, how);
      if (how.failed) memberwise.incomplete.add(key);
      if (members !== AWS_NO_VALUE) resolved[key] = members;
      continue;
    }
    try {
      // Clone first, or a `Fn::Split` hoisted into the shared template becomes `['a','b']`. Clone
      // inside the try: structuredClone throws DataCloneError on a function value.
      const resolvedValue = await resolveFn(structuredClone(value));
      // Drop a top-level `Ref: AWS::NoValue` as deploy does, or the kept symbol plans a phantom
      // UPDATE.
      if (resolvedValue === AWS_NO_VALUE) continue;
      resolved[key] = resolvedValue;
    } catch {
      resolved[key] = value;
      if (piece) memberwise.incomplete.add(key);
    }
  }
  return resolved;
}

function holdsSecretPiece(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsSecretPiece);
  if (!isPlainObject(value)) return false;
  return Object.entries(value).some(([key, member]) =>
    key === 'Fn::Split' ? valueMentionsDynamicReference(member) : holdsSecretPiece(member)
  );
}

/** Resolves each member once, and leaves only the ones that do not resolve as written. */
async function resolveMembers(
  value: unknown,
  resolveFn: IntrinsicResolveFn,
  how: MemberResolution & { failed: boolean }
): Promise<unknown> {
  const resolve = (member: unknown): Promise<unknown> => resolveMembers(member, resolveFn, how);
  if (holdsSecretPiece(value)) {
    if (Array.isArray(value)) {
      const scopes = value.map(() => ({ ...how }));
      const items = await Promise.all(
        value.map((item, i) => resolveMembers(item, resolveFn, scopes[i]!))
      );
      how.failed ||= scopes.some(({ failed }) => failed);
      return items.filter((item) => item !== AWS_NO_VALUE);
    }
    const members = value as Record<string, unknown>;
    const key = intrinsicKey(members);
    if (key === undefined) {
      const entries: Array<[string, unknown]> = [];
      for (const [name, member] of Object.entries(members)) {
        entries.push([name, await resolve(member)]);
      }
      return Object.fromEntries(entries.filter(([, member]) => member !== AWS_NO_VALUE));
    }
    const branches = members['Fn::If'];
    if (Array.isArray(branches) && branches.length === 3) {
      const [name, whenTrue, whenFalse] = branches as unknown[];
      if (typeof name === 'string' && Object.hasOwn(how.conditions, name)) {
        return resolve(how.conditions[name] ? whenTrue : whenFalse);
      }
    }
  }
  if (how.failed && !how.lookUpAfterFailure && mayLookUp(value)) return value;
  try {
    return await resolveFn(structuredClone(value));
  } catch {
    how.failed = true;
    return value;
  }
}

const LOOKUPS = new Set(['Fn::ImportValue', 'Fn::GetStackOutput', 'Fn::GetAZs', 'Fn::GetAtt']);

/** Whether resolving a value may read more than the template, its parameters and the state. */
function mayLookUp(value: unknown): boolean {
  if (typeof value === 'string') return valueMentionsDynamicReference(value);
  if (Array.isArray(value)) return value.some(mayLookUp);
  if (!isPlainObject(value)) return false;
  return Object.entries(value).some(
    ([key, member]) =>
      LOOKUPS.has(key) ||
      (key === 'Fn::Sub' && /\$\{[^}!]*\./.test(JSON.stringify(member))) ||
      mayLookUp(member)
  );
}

/** State from older cdkd lacks these fields, so undefined on both sides must read as unchanged. */
export function compareAttributes(
  this: DiffCalculator,
  currentResource: ResourceState,
  desiredResource: TemplateResource
): AttributeChange[] {
  const changes: AttributeChange[] = [];
  if (currentResource.deletionPolicy !== desiredResource.DeletionPolicy) {
    changes.push({
      attribute: 'DeletionPolicy',
      oldValue: currentResource.deletionPolicy,
      newValue: desiredResource.DeletionPolicy,
    });
  }
  if (currentResource.updateReplacePolicy !== desiredResource.UpdateReplacePolicy) {
    changes.push({
      attribute: 'UpdateReplacePolicy',
      oldValue: currentResource.updateReplacePolicy,
      newValue: desiredResource.UpdateReplacePolicy,
    });
  }
  return changes;
}

export async function compareProperties(
  this: DiffCalculator,
  resourceType: string,
  currentProperties: Record<string, unknown>,
  desiredProperties: Record<string, unknown>,
  maskForLog?: MaskerFn,
  resource?: Pick<ReplacementSiblings, 'physicalId' | 'generatedName' | 'observedProperties'>
): Promise<PropertyChange[]> {
  const changes: PropertyChange[] = [];

  // A custom resource's `Timestamp` must be compared too: CloudFormation sends an Update for it,
  // which re-runs the handler.
  const allKeys = new Set([...Object.keys(currentProperties), ...Object.keys(desiredProperties)]);

  // A nested createOnly path forces replacement only when the value at that path changes; sibling
  // sub-properties update in place.
  let createOnlyPaths: ReadonlyArray<readonly string[]> | undefined;

  for (const key of allKeys) {
    const oldValue = currentProperties[key];
    const newValue = desiredProperties[key];

    if (!this.valuesEqual(oldValue, newValue)) {
      const siblings: ReplacementSiblings = {
        oldProperties: currentProperties,
        newProperties: desiredProperties,
        ...resource,
      };
      if (namesSameCreateTimeValue(resourceType, key, oldValue, newValue, siblings)) {
        changes.push({ path: key, oldValue, newValue, requiresReplacement: false });
        continue;
      }
      let requiresReplacement = this.replacementRules.requiresReplacement(
        resourceType,
        key,
        oldValue,
        newValue,
        siblings
      );

      const equal = (a: unknown, b: unknown): boolean => this.valuesEqual(a, b);
      const classified = this.replacementRules.isClassified(resourceType, key);
      if (!requiresReplacement && !classified) {
        if (createOnlyPaths === undefined) {
          createOnlyPaths = await getCreateOnlyPropertyPaths(resourceType);
        }
        if (
          createOnlyPathsChangeReplaces(
            resourceType,
            createOnlyPaths,
            key,
            oldValue,
            newValue,
            equal,
            desiredProperties
          )
        ) {
          requiresReplacement = true;
          this.logger.debug(
            `Property ${key} of ${resourceType} changed a createOnly path per the CFn schema — requires replacement`
          );
        }
      }

      let switchedOff: string | undefined;
      if (!requiresReplacement && !classified) {
        switchedOff = switchedOffReplacingMember(resourceType, key, oldValue, newValue);
        if (switchedOff !== undefined) {
          requiresReplacement = true;
          this.logger.debug(
            safeMsg`${switchedOff} of ${resourceType} is switched off — requires replacement`
          );
        }
      }

      if (isRemoval(oldValue, newValue)) {
        if (requiresReplacement && classified) {
          if (createOnlyPaths === undefined) {
            createOnlyPaths = await getCreateOnlyPropertyPaths(resourceType);
          }
          requiresReplacement = handVerdictReplacesOnRemoval(
            resourceType,
            createOnlyPaths,
            key,
            oldValue,
            equal,
            desiredProperties
          );
        } else if (
          !requiresReplacement &&
          // An `updateableProperties` verdict covers a change, never a removal; only a conditional
          // predicate decides its own removal.
          !this.replacementRules.rules.get(resourceType)?.conditionalReplacements?.has(key) &&
          removalMeasuredToReplace(resourceType, [key], oldValue, desiredProperties)
        ) {
          requiresReplacement = true;
        }
      }

      changes.push({
        path: key,
        oldValue,
        newValue,
        requiresReplacement,
        ...(switchedOff !== undefined && { switchedOffReplacement: true as const }),
      });

      if (requiresReplacement) {
        const mask = maskerOrIdentity(maskForLog);
        const [oldText, newText] = replacementSidesForLog(oldValue, newValue, mask);
        this.logger.debug(
          mask(
            // Mask key and type BEFORE `safeMsg`: it strips control characters and could split a
            // needle out of reach.
            safeMsg`Property ${mask(key)} of ${mask(resourceType)} requires replacement (from ${oldText} to ${newText})`
          )
        );
      }
    }
  }

  return changes;
}

/**
 * Two `***` values cannot judge nested paths or conditional rules: only an unconditional registry
 * rule or a whole-key create-only property replaces.
 */
export async function maskedEditRequiresReplacement(
  this: DiffCalculator,
  resourceType: string,
  key: string,
  oldValue: unknown,
  newValue: unknown,
  siblings: ReplacementSiblings
): Promise<boolean> {
  if (this.replacementRules.requiresReplacement(resourceType, key, oldValue, newValue, siblings)) {
    return true;
  }
  if (
    this.replacementRules.isClassified(resourceType, key) &&
    this.replacementRules.conditionalReplacementVerdict(
      resourceType,
      key,
      oldValue,
      newValue,
      siblings
    ) === undefined
  ) {
    return false;
  }
  const createOnlyPaths = await getCreateOnlyPropertyPaths(resourceType);
  return createOnlyPaths.some((path) => path.length === 1 && path[0] === key);
}

export function isIntrinsic(value: unknown): boolean {
  if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const keys = Object.keys(value as Record<string, unknown>);
  return keys.length === 1 && DiffCalculator.INTRINSIC_KEYS.has(keys[0]!);
}

export function valuesEqual(this: DiffCalculator, a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }

  if (a == null || b == null) {
    return a === b;
  }

  const aIntrinsic = DiffCalculator.isIntrinsic(a);
  const bIntrinsic = DiffCalculator.isIntrinsic(b);
  if (aIntrinsic !== bIntrinsic) {
    return false;
  }

  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) {
      return false;
    }
    return a.every((val, index) => this.valuesEqual(val, b[index]));
  }

  if (typeof a === 'object' && typeof b === 'object') {
    const aObj = a as Record<string, unknown>;
    const bObj = b as Record<string, unknown>;

    const aKeys = Object.keys(aObj);
    const bKeys = Object.keys(bObj);

    // Compare both directions: a key removed from a nested map is a real change (state holds
    // template values, not AWS defaults).
    if (aKeys.length !== bKeys.length) {
      return false;
    }
    for (const key of bKeys) {
      if (!Object.hasOwn(aObj, key)) {
        return false;
      }
      if (!this.valuesEqual(aObj[key], bObj[key])) {
        return false;
      }
    }
    return true;
  }

  return false;
}
