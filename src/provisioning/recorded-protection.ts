import { DELETION_PROTECTION_DOC_POINTER } from './replacement-protection-advice.js';
import { coerceCfnBoolean } from './config-shape.js';
import {
  PROTECTION_PROPERTY_BY_TYPE,
  isProtectionValueActive,
  perType,
  readProtection,
  type ProtectionLocator,
} from './protection-flags.js';

const READER_LABELS: Record<string, string> = {
  'AWS::DynamoDB::GlobalTable': 'DeletionProtectionEnabled on the table or a replica',
  'AWS::ElasticLoadBalancingV2::LoadBalancer': 'LoadBalancerAttributes deletion_protection.enabled',
};

/**
 * An ASG's `prevent-force-deletion` blocks only a forced delete, and the deploy path does not
 * force one.
 */
const REPLACEMENT_BLOCKING_VALUES: Record<string, ReadonlySet<unknown>> = {
  'AWS::AutoScaling::AutoScalingGroup': new Set(['prevent-all-deletion']),
};

function labelFor(resourceType: string, locator: ProtectionLocator): string | undefined {
  if (typeof locator === 'string') return locator;
  if (typeof locator === 'function') return perType(READER_LABELS, resourceType);
  return locator.join('.');
}

export function readerLocatedTypesWithoutLabel(): string[] {
  return Object.entries(PROTECTION_PROPERTY_BY_TYPE)
    .filter(([type, locator]) => labelFor(type, locator) === undefined)
    .map(([type]) => type);
}

/**
 * Show a value only if it is from a cdkd-authored closed set, so no unvetted recorded value
 * reaches the message.
 */
function protectionFragment(
  resourceType: string,
  locator: ProtectionLocator,
  label: string,
  bag: Record<string, unknown> | undefined,
  region: string | undefined
): string | undefined {
  if (bag === undefined) return undefined;
  const value = readProtection(bag, locator, region);
  const blocking = perType(REPLACEMENT_BLOCKING_VALUES, resourceType);
  const on = blocking ? blocking.has(value) : isProtectionValueActive(resourceType, value);
  if (!on) return undefined;
  // Any case: state may hold the template's `'True'`.
  if (coerceCfnBoolean(value) === true) return `${label}: true`;
  if (typeof value === 'string') return `${label}: ${value}`;
  return `${label} enabled`;
}

export function recordedProtectionEvidence(
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  observedBag: Record<string, unknown> | undefined,
  region: string | undefined
): string | undefined {
  const locator = perType(PROTECTION_PROPERTY_BY_TYPE, resourceType);
  if (locator === undefined) return undefined;
  const label = labelFor(resourceType, locator);
  if (label === undefined) return undefined;
  const recorded = protectionFragment(resourceType, locator, label, properties, region);
  if (recorded) return `cdkd's recorded properties for this resource carry ${recorded}`;
  const observed = protectionFragment(resourceType, locator, label, observedBag, region);
  if (observed) return `the AWS read-back cdkd stored for this resource carries ${observed}`;
  return undefined;
}

/**
 * Name both outcomes: a delete-first replacement fails; a create-first one completes and leaves
 * the old resource outside state.
 */
export function recordedProtectionNote(evidence: string, flags: string): string {
  return (
    `${evidence}. AWS refuses to delete the resource while that protection is on, and ` +
    `cdkd deploy has no --remove-protection flag to clear it (only cdkd destroy and ` +
    `cdkd state destroy act on one), so ${flags} alone does not remove the old resource: ` +
    `depending on the replacement order, the deploy either fails at that delete or ` +
    `completes leaving the old resource, and its data, in AWS and no longer tracked by ` +
    `cdkd. Read ${DELETION_PROTECTION_DOC_POINTER} before you disable anything, then turn ` +
    `the protection off out of band (the console, or the service's own API) and re-run ` +
    `with ${flags}.`
  );
}
