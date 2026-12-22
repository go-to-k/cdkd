import { ListAccessKeysCommand, NoSuchEntityException, type IAMClient } from '@aws-sdk/client-iam';
import type { ResourceDeleteResult } from '../types/resource.js';
import { safeMsg } from '../utils/display-safe.js';
import {
  HELD_KEY_SKIP_REASON,
  hasHeldCredentials,
  heldKeyRefusal,
} from '../deployment/held-credential-registry.js';

export { HELD_KEY_SKIP_REASON };

const skipped: ResourceDeleteResult = { outcome: 'skipped', reason: HELD_KEY_SKIP_REASON };

/**
 * A delete of a kept rotated access key, or of an IAM user owning one (IAM deletes a user's keys
 * with it), is skipped with a warning. Owners are matched by the key ids IAM lists, never by name;
 * no call is made while this process knows no kept key.
 */
export async function heldKeyDeleteSkip(
  iam: () => Pick<IAMClient, 'send'>,
  resourceType: string,
  physicalId: string,
  warn: (message: string) => void
): Promise<ResourceDeleteResult | undefined> {
  if (resourceType === 'AWS::IAM::AccessKey') {
    const refusal = heldKeyRefusal(physicalId);
    if (refusal === undefined) return undefined;
    warn(refusal);
    return skipped;
  }
  if (resourceType !== 'AWS::IAM::User' || !hasHeldCredentials()) return undefined;
  let keyIds: unknown[];
  try {
    const listed = await iam().send(new ListAccessKeysCommand({ UserName: physicalId }));
    keyIds = (listed.AccessKeyMetadata ?? []).map((key) => key.AccessKeyId);
  } catch (error) {
    if (error instanceof NoSuchEntityException) return undefined;
    warn(
      safeMsg`Not deleting the IAM user ${physicalId}: cdkd keeps an access key for resources that ` +
        `may still use it and could not list this user's access keys to tell whether it owns it.`
    );
    return skipped;
  }
  for (const keyId of keyIds) {
    const refusal = heldKeyRefusal(keyId, safeMsg`the IAM user ${physicalId}`);
    if (refusal === undefined) continue;
    warn(refusal);
    return skipped;
  }
  return undefined;
}
