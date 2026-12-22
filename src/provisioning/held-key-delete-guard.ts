import type { ResourceDeleteResult } from '../types/resource.js';
import {
  ACCESS_KEY_HELD_SKIP_REASON,
  ACCESS_KEY_REFUSED_SKIP_REASON,
  accessKeyDeleteRefusal,
  userAccessKeysRefusal,
} from '../deployment/stack-access-keys.js';

/** Skips deleting an access key the operating stack may not delete (kept, or no stack scope). */
export function heldAccessKeyDeleteSkip(
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  logger: { warn: (message: string) => void }
): ResourceDeleteResult | undefined {
  if (resourceType !== 'AWS::IAM::AccessKey') return undefined;
  const refusal = accessKeyDeleteRefusal(physicalId, properties?.['UserName']);
  if (refusal === undefined) return undefined;
  logger.warn(refusal.message);
  // Spelled per reason: the skip-reason fence accepts only a literal `*_SKIP_REASON` identifier.
  return refusal.reason === ACCESS_KEY_HELD_SKIP_REASON
    ? { outcome: 'skipped', reason: ACCESS_KEY_HELD_SKIP_REASON }
    : { outcome: 'skipped', reason: ACCESS_KEY_REFUSED_SKIP_REASON };
}

/** Skips deleting `userName` while it has any access key, as IAM's DeleteConflict. */
export function userAccessKeysDeleteSkip(
  userName: string,
  keyIds: readonly string[],
  logger: { warn: (message: string) => void }
): ResourceDeleteResult | undefined {
  const refusal = userAccessKeysRefusal(userName, keyIds);
  if (refusal === undefined) return undefined;
  logger.warn(refusal.message);
  return refusal.reason === ACCESS_KEY_HELD_SKIP_REASON
    ? { outcome: 'skipped', reason: ACCESS_KEY_HELD_SKIP_REASON }
    : { outcome: 'skipped', reason: ACCESS_KEY_REFUSED_SKIP_REASON };
}
