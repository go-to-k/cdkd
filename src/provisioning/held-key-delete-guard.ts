import type { ResourceDeleteResult } from '../types/resource.js';
import {
  ACCESS_KEY_SKIP_REASON,
  heldAccessKeyRefusal,
  userAccessKeysRefusal,
} from '../deployment/stack-access-keys.js';

export const accessKeySkipped: ResourceDeleteResult = {
  outcome: 'skipped',
  reason: ACCESS_KEY_SKIP_REASON,
};

/** Skips deleting a key the operating stack keeps for its readers, outside its explicit destroy. */
export function heldAccessKeyDeleteSkip(
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  logger: { warn: (message: string) => void }
): ResourceDeleteResult | undefined {
  if (resourceType !== 'AWS::IAM::AccessKey') return undefined;
  const refusal = heldAccessKeyRefusal(physicalId, properties?.['UserName']);
  if (refusal === undefined) return undefined;
  logger.warn(refusal);
  return accessKeySkipped;
}

/** Skips deleting `userName` while it has a key the operating stack may not delete. */
export function userAccessKeysDeleteSkip(
  userName: string,
  keyIds: readonly string[],
  logger: { warn: (message: string) => void }
): ResourceDeleteResult | undefined {
  const refusal = userAccessKeysRefusal(userName, keyIds);
  if (refusal === undefined) return undefined;
  logger.warn(refusal);
  return accessKeySkipped;
}
