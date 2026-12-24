import type { TemplateResource } from '../../types/resource.js';
import type { PropertyChange, AttributeChange, ResourceState } from '../../types/state.js';
import type { ReplacementSiblings } from '../replacement-rules.js';
import { getCreateOnlyPropertyPaths } from '../../provisioning/create-only-properties.js';
import {
  createOnlyPathsChangeReplaces,
  handVerdictReplacesOnRemoval,
  isRemoval,
  removalMeasuredToReplace,
  switchedOffReplacingMember,
} from '../replacement-rules/removal-arm.js';
import { isIntrinsicShaped } from '../../provisioning/create-only-properties.js';
import { defineOwnKey } from '../../utils/own-keys.js';
import { isSelectOutOfBounds } from '../../deployment/intrinsic-resolver/string-functions.js';
import { dynamicReferenceTokens } from '../../deployment/secret-redaction/redact-path/reference-tokens.js';
import { AWS_NO_VALUE } from '../../deployment/intrinsic-function-resolver.js';
import { maskerOrIdentity, type MaskerFn } from '../../provisioning/masked-retry-logger.js';
import { safeMsg } from '../../utils/display-safe.js';
import { DiffCalculator } from '../diff-calculator.js';
import { type IntrinsicResolveFn, replacementSidesForLog } from './shared.js';

export async function resolveBestEffort(
  this: DiffCalculator,
  properties: Record<string, unknown>,
  resolveFn: IntrinsicResolveFn
): Promise<Record<string, unknown>> {
  const resolved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(properties)) {
    try {
      const resolvedValue = takesSecretPiece(value)
        ? await resolveAroundSecretPieces(value, resolveFn)
        : // Resolve a clone: callers reuse this template, and a resolved value written into it reads
          // as a literal at deploy, skipping real changes.
          await resolveFn(structuredClone(value));
      // The resolver drops AWS::NoValue only inside an enclosing object; a top-level symbol kept
      // here diffs as a change.
      if (resolvedValue === AWS_NO_VALUE) continue;
      resolved[key] = resolvedValue;
    } catch {
      resolved[key] = value;
    }
  }
  return resolved;
}

function takesSecretPiece(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(
    ([key, member]) =>
      (key === 'Fn::Select' && dynamicReferenceTokens(JSON.stringify(member)).length > 0) ||
      takesSecretPiece(member)
  );
}

/**
 * A comparison leaves a secret unresolved, so a piece taken out of one selects nothing. Kept as
 * written, it must not leave the members beside it unresolved, which would read as changed. Any
 * other failure is thrown: the whole property then reads as changed and the deploy reports it.
 */
async function resolveAroundSecretPieces(
  value: unknown,
  resolveFn: IntrinsicResolveFn
): Promise<unknown> {
  if (value === null || typeof value !== 'object' || isIntrinsicShaped(value)) {
    try {
      return await resolveFn(structuredClone(value));
    } catch (error) {
      if (takesSecretPiece(value) && isSelectOutOfBounds(error)) return value;
      throw error;
    }
  }
  if (Array.isArray(value)) {
    const members: unknown[] = [];
    for (const member of value as unknown[]) {
      const resolved = await resolveAroundSecretPieces(member, resolveFn);
      if (resolved !== AWS_NO_VALUE) members.push(resolved);
    }
    return members;
  }
  const out: Record<string, unknown> = {};
  for (const [key, member] of Object.entries(value)) {
    const resolved = await resolveAroundSecretPieces(member, resolveFn);
    if (resolved !== AWS_NO_VALUE) defineOwnKey(out, key, resolved);
  }
  return out;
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
  resource?: Pick<ReplacementSiblings, 'physicalId' | 'generatedName'>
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
      let requiresReplacement = this.replacementRules.requiresReplacement(
        resourceType,
        key,
        oldValue,
        newValue,
        { oldProperties: currentProperties, newProperties: desiredProperties, ...resource }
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
