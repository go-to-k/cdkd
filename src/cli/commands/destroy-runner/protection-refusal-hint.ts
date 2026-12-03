import { removeProtectionTypes } from '../../../provisioning/remove-protection-types.js';
import { isProtectionRefusal } from '../../../provisioning/protection-refusal.js';

export { isProtectionRefusal };

/**
 * The line a destroy prints under a delete AWS refused for the resource's
 * deletion protection (issue #6855). The failure itself shows only AWS's
 * error code, as AWS text is withheld below `--verbose`, so without this the
 * reader learns neither the cause nor the flag that removes it. The text is
 * cdkd's own and quotes nothing AWS wrote. It never renders `physicalId`:
 * `scripts/check-secret-physical-id-log.ts` relies on that.
 *
 * `undefined` when `--remove-protection` was already passed (the flip ran and
 * the delete failed anyway, so the flag is not the way out), for a type the
 * flag does not cover, or when the failure is not a protection refusal.
 */
export function protectionRefusalHint(
  error: unknown,
  resourceType: string,
  removeProtection: boolean | undefined,
  physicalId?: string
): string | undefined {
  if (removeProtection === true) return undefined;
  if (!removeProtectionTypes().includes(resourceType)) return undefined;
  if (!isProtectionRefusal(error, physicalId)) return undefined;
  return (
    'AWS refused the delete because deletion protection is on for this resource. ' +
    'Re-run the destroy with --remove-protection to turn it off and delete it.'
  );
}
