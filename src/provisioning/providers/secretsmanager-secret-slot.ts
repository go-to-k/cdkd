import { getStackRecords } from '../../deployment/stack-records-scope.js';
import { safeMsg } from '../../utils/display-safe.js';
import { holdsUnresolvedValue } from '../policy-document-content.js';
import { errorNamed } from '../resource-absence.js';
import { survivingHolderOfPhysicalId } from '../surviving-holders.js';

type Bag = Record<string, unknown>;

/**
 * Whether a Secrets Manager write failed because the secret is gone or
 * scheduled for deletion (Secrets Manager refuses every write to the latter).
 * Either way the secret holds no policy or rotation a delete must remove
 * (go-to-k/cdkd#8351).
 */
export function secretGoneOrDeleting(error: unknown): boolean {
  if (errorNamed(error, 'ResourceNotFoundException')) return true;
  if (!errorNamed(error, 'InvalidRequestException')) return false;
  const message = error instanceof Error ? error.message : '';
  return /marked for deletion/i.test(message);
}

/**
 * What a delete of one slot on a secret (its resource policy, its rotation)
 * does about another record of `type` on the same secret that outlives the
 * operation (a renamed construct: `specs/tla/secret-slot`, go-to-k/cdkd#8351):
 *
 * - `clear`: no such record; the delete clears the slot.
 * - `leave`: the record was written by this very deploy, after the deleted
 *   one, and that write set the slot (`writesSlot`: a hosted-only rotation
 *   schedule's create sets nothing), so the slot already holds it; or its
 *   recorded bag holds a redacted
 *   or unresolved value (`***`, `{{resolve:`), which must never reach AWS,
 *   so the slot is left as it is with a warning naming the two logical ids.
 * - `restore`: the delete writes the record's bag back to the slot.
 */
export function secretSlotSurvivor(
  type: string,
  logicalId: string,
  physicalId: string,
  warn: (message: string) => void,
  writesSlot: (bag: Bag) => boolean = () => true
): { kind: 'clear' } | { kind: 'leave' } | { kind: 'restore'; holder: string; bag: Bag } {
  const survivor = survivingHolderOfPhysicalId(type, logicalId, physicalId);
  if (!survivor) return { kind: 'clear' };
  const [holder, record] = survivor;
  const bag = record.properties ?? {};
  if (getStackRecords()?.writtenFreshThisRun?.(holder) === true && writesSlot(bag)) {
    return { kind: 'leave' };
  }
  if (holdsUnresolvedValue(bag)) {
    warn(
      safeMsg`${logicalId}: ${holder} still holds this secret's ${type}, but its recorded properties hold a secret reference cdkd does not send back, so the secret is left as it is. Deploy ${holder} again to write its value.`
    );
    return { kind: 'leave' };
  }
  return { kind: 'restore', holder, bag };
}
