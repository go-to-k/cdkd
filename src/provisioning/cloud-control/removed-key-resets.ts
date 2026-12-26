import type { UpdateContext } from '../../types/resource.js';
import {
  NETWORK_INTERFACE_TYPE,
  normalizeRemovedPrivateAddresses,
} from './eni-secondary-addresses.js';

const S3_BUCKET_TYPE = 'AWS::S3::Bucket';

/** Canned ACLs that grant nobody but the owner, so removing them changes nothing. */
const OWNER_ONLY: ReadonlySet<unknown> = new Set(['Private', 'BucketOwnerFullControl']);

function ownershipOf(bag: Readonly<Record<string, unknown>> | undefined): unknown {
  const rules = (bag?.['OwnershipControls'] as { Rules?: unknown } | undefined)?.Rules;
  return Array.isArray(rules)
    ? (rules[0] as { ObjectOwnership?: unknown } | undefined)?.ObjectOwnership
    : undefined;
}

/**
 * CloudFormation resets a removed AccessControl to Private. Cloud Control never reads the key back,
 * so its removal sends nothing: declare the reset instead. S3 refuses any ACL on a bucket that
 * already disables ACLs.
 */
export async function resetRemovedBucketAcl(
  resourceType: string,
  previous: Readonly<Record<string, unknown>>,
  desired: Record<string, unknown>,
  readLive: () => Promise<Readonly<Record<string, unknown>> | undefined>,
  unsettled?: ReadonlySet<string>
): Promise<void> {
  if (resourceType !== S3_BUCKET_TYPE) return;
  const removed = previous['AccessControl'];
  // After a failed update nothing says which ACL AWS holds, and no read can.
  if (unsettled?.has('AccessControl') !== true) {
    if (removed === undefined || removed === null || OWNER_ONLY.has(removed)) return;
  }
  if (desired['AccessControl'] !== undefined) return;
  if (ownershipOf(await readLive()) === 'BucketOwnerEnforced') return;
  desired['AccessControl'] = 'Private';
}

/** Turns a removal Cloud Control would not apply into the value CloudFormation leaves. */
export async function resetRemovedKeys(
  resourceType: string,
  cleaned: { previous: Record<string, unknown>; desired: Record<string, unknown> },
  context: UpdateContext | undefined,
  readLive: () => Promise<Readonly<Record<string, unknown>> | undefined>
): Promise<void> {
  if (resourceType === NETWORK_INTERFACE_TYPE) {
    normalizeRemovedPrivateAddresses(cleaned.previous, cleaned.desired, context);
  }
  await resetRemovedBucketAcl(
    resourceType,
    cleaned.previous,
    cleaned.desired,
    readLive,
    context?.unsettledProperties
  );
}
