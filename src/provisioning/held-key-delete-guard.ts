import type { ResourceDeleteResult } from '../types/resource.js';
import {
  ACCESS_KEY_HELD_SKIP_REASON,
  ACCESS_KEY_REFUSED_SKIP_REASON,
  accessKeyDeleteRefusal,
  userAccessKeysRefusal,
} from '../deployment/stack-access-keys.js';

/** Skips deleting an access key the operating stack may not delete (kept, or no stack scope). */
export function heldAccessKeyDeleteSkip(
  logicalId: string,
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  logger: { warn: (message: string) => void }
): ResourceDeleteResult | undefined {
  if (resourceType !== 'AWS::IAM::AccessKey') return undefined;
  const refusal = accessKeyDeleteRefusal(physicalId, properties?.['UserName'], logicalId);
  if (refusal === undefined) return undefined;
  logger.warn(refusal.message);
  // Spelled per reason: the skip-reason fence accepts only a literal `*_SKIP_REASON` identifier.
  return refusal.reason === ACCESS_KEY_HELD_SKIP_REASON
    ? { outcome: 'skipped', reason: ACCESS_KEY_HELD_SKIP_REASON }
    : { outcome: 'skipped', reason: ACCESS_KEY_REFUSED_SKIP_REASON };
}

/** Skips deleting `userName` while a cdkd state records one of its keys, or cannot be read. */
export async function userAccessKeysDeleteSkip(
  userName: string,
  keyIds: readonly string[],
  logger: { warn: (message: string) => void },
  fresh = false
): Promise<ResourceDeleteResult | undefined> {
  const refusal = await userAccessKeysRefusal(userName, keyIds, fresh);
  if (refusal === undefined) return undefined;
  logger.warn(refusal.message);
  return refusal.reason === ACCESS_KEY_HELD_SKIP_REASON
    ? { outcome: 'skipped', reason: ACCESS_KEY_HELD_SKIP_REASON }
    : { outcome: 'skipped', reason: ACCESS_KEY_REFUSED_SKIP_REASON };
}
