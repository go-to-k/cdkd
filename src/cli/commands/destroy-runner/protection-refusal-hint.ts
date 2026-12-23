import {
  isProtectionRefusal,
  protectionRefusalWayOut,
} from '../../../provisioning/protection-refusal.js';

import { isMarkedNameTaken } from '../../../provisioning/name-taken.js';
import { takenNameDestroyRemedy } from '../../../deployment/old-copy-mismatch.js';

export { isProtectionRefusal };

/** Never render `physicalId` here: `scripts/check-secret-physical-id-log.ts` relies on that. */
export function protectionRefusalHint(
  error: unknown,
  resourceType: string,
  removeProtection: boolean | undefined,
  physicalId?: string
): string | undefined {
  if (protectionRefusalWayOut(error, resourceType, physicalId, removeProtection) !== 'flag') {
    return undefined;
  }
  return (
    'AWS refused the delete because deletion protection is on for this resource. ' +
    'Re-run the destroy with --remove-protection to turn it off and delete it.'
  );
}

export function supersededDestroyRemedy(
  error: unknown,
  resourceType: string,
  removeProtection: boolean | undefined,
  physicalId: string
): string {
  if (isMarkedNameTaken(error)) return takenNameDestroyRemedy();
  const way = protectionRefusalWayOut(error, resourceType, physicalId, removeProtection);
  if (way === 'flag') {
    return `State preserved: it stays recorded. ${protectionRefusalHint(error, resourceType, removeProtection, physicalId)!}`;
  }
  if (way === 'manual') {
    return (
      'State preserved: it stays recorded. AWS refused the delete because deletion protection is on ' +
      "for this resource; turn it off in the console or with the service's own API, then re-run the destroy."
    );
  }
  return 'State preserved: it stays recorded, and a re-run of the destroy retries it.';
}
