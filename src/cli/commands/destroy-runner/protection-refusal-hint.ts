import {
  isProtectionRefusal,
  protectionRefusalWayOut,
} from '../../../provisioning/protection-refusal.js';

export { isProtectionRefusal };

/**
 * The line a destroy prints under a delete AWS refused for the resource's
 * deletion protection (issue #6855): the destroy's own resources, its
 * superseded entries and the create-token ledger's (go-to-k/cdkd#8636). The
 * failure itself shows only AWS's error code, as AWS text is withheld below
 * `--verbose`, so without this the reader learns neither the cause nor the
 * flag that removes it. The text is cdkd's own and quotes nothing AWS wrote.
 * It never renders `physicalId`: `scripts/check-secret-physical-id-log.ts`
 * relies on that.
 *
 * `undefined` when `--remove-protection` was already passed (the flip ran and
 * the delete failed anyway, so the flag is not the way out), for a type the
 * flag does not cover, or when the failure is not a protection refusal
 * (`protectionRefusalWayOut`, which every printer of a delete failure reads).
 */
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

/**
 * The remedy a destroy prints after a superseded entry's failed delete
 * (go-to-k/cdkd#8636): the entry stays recorded, and a protection refusal
 * names `--remove-protection` rather than a plain re-run, which fails the
 * same way.
 */
export function supersededDestroyRemedy(
  error: unknown,
  resourceType: string,
  removeProtection: boolean | undefined,
  physicalId: string
): string {
  const way = protectionRefusalWayOut(error, resourceType, physicalId, removeProtection);
  if (way === 'flag') {
    return `State preserved: it stays recorded. ${protectionRefusalHint(error, resourceType, removeProtection, physicalId)!}`;
  }
  // The flag cannot help (already passed, or a type it does not cover): a
  // plain re-run fails the same way until the protection is off.
  if (way === 'manual') {
    return (
      'State preserved: it stays recorded. AWS refused the delete because deletion protection is on ' +
      "for this resource; turn it off in the console or with the service's own API, then re-run the destroy."
    );
  }
  return 'State preserved: it stays recorded, and a re-run of the destroy retries it.';
}
