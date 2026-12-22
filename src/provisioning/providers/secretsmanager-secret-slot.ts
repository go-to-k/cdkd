import { getStackRecords } from '../../deployment/stack-records-scope.js';
import { safeMsg } from '../../utils/display-safe.js';
import { holdsUnresolvedValue } from '../policy-document-content.js';
import { errorNamed } from '../resource-absence.js';
import { survivingHolderOfPhysicalId } from '../surviving-holders.js';

type Bag = Record<string, unknown>;

export function secretGoneOrDeleting(error: unknown): boolean {
  if (errorNamed(error, 'ResourceNotFoundException')) return true;
  if (!errorNamed(error, 'InvalidRequestException')) return false;
  const message = error instanceof Error ? error.message : '';
  return /marked for deletion/i.test(message);
}

/** Never write a recorded bag holding `***` or `{{resolve:` back to AWS. */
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
