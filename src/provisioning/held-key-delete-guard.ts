import type { ResourceDeleteResult } from '../types/resource.js';
import { accessKeyDeleteRefusal, userAccessKeysRefusal } from '../deployment/stack-access-keys.js';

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
  return { outcome: 'skipped', reason: refusal.reason };
}

/** Skips deleting `userName` while it has a key the operating stack may not delete. */
export function userAccessKeysDeleteSkip(
  userName: string,
  keyIds: readonly string[],
  logger: { warn: (message: string) => void }
): ResourceDeleteResult | undefined {
  const refusal = userAccessKeysRefusal(userName, keyIds);
  if (refusal === undefined) return undefined;
  logger.warn(refusal.message);
  return { outcome: 'skipped', reason: refusal.reason };
}
