import { isDeepStrictEqual } from 'node:util';
import { getStackRecords } from '../deployment/stack-records-scope.js';
import type { ResourceState } from '../types/state.js';
import { safeMsg } from '../utils/display-safe.js';
import { holdsUnresolvedValue, policyContentKey } from './policy-document-content.js';
import { comparableBag, scalarText } from './comparable-scalars.js';

/**
 * go-to-k/cdkd#7371: the OTHER records of the stack, of `resourceType`, whose
 * AWS resource outlives the operation deleting `logicalId`
 * (`StackRecordsView.survivors`). A construct moved or renamed gets a new
 * logical id, which is created before the old one is deleted; for a type
 * whose create lands on the object the old record already holds (`Subscribe`
 * hands back the existing subscription, `SetQueueAttributes` /
 * `SetTopicAttributes` overwrite the one policy of a queue / topic), both
 * records then name that object, and deleting either removes what the other
 * describes. The same holds in reverse when a rollback deletes the CREATE.
 * CloudFormation keeps the object; so does a delete that asks this first.
 *
 * Empty outside a deploy, destroy or rollback replay (no view bound).
 */
export function otherSurvivingRecordsOfType(
  resourceType: string,
  logicalId: string
): Array<readonly [string, ResourceState]> {
  const out: Array<readonly [string, ResourceState]> = [];
  for (const entry of getStackRecords()?.survivors() ?? []) {
    if (entry[0] !== logicalId && entry[1].resourceType === resourceType) out.push(entry);
  }
  return out;
}

/**
 * go-to-k/cdkd#7372: the first other surviving record of `resourceType` whose
 * physical id is `physicalId`, for a type whose create hands back the object
 * a held key already names (`PutAnomalyDetector`, an idempotent
 * `CreateListener`): both records then carry one id, and the delete of
 * either would remove what the other describes. `accept` narrows the holders
 * (a Cloud Control record only, where the id is the type's primary
 * identifier). No AWS call.
 */
export function survivingHolderOfPhysicalId(
  resourceType: string,
  logicalId: string,
  physicalId: string,
  accept: (record: ResourceState) => boolean = () => true
): readonly [string, ResourceState] | undefined {
  return otherSurvivingRecordsOfType(resourceType, logicalId).find(
    ([, record]) => record.physicalId === physicalId && accept(record)
  );
}

/**
 * go-to-k/cdkd#7372: the members (a group membership, a route table's
 * propagation, a listener's certificate) other surviving records of
 * `resourceType` also add, for a type whose create adds members another
 * record may add too (`AddUserToGroup`, `EnableVgwRoutePropagation`,
 * `AddListenerCertificates` succeed on a member already there). A delete
 * removes only the members no survivor adds. `members` reads a record's
 * member keys (empty for one it cannot read). No AWS call.
 */
export function membersHeldBySurvivors(
  resourceType: string,
  logicalId: string,
  members: (record: ResourceState) => readonly string[]
): Map<string, string> {
  const held = new Map<string, string>();
  for (const [holder, record] of otherSurvivingRecordsOfType(resourceType, logicalId)) {
    // go-to-k/cdkd#8038: a member a record holds as a number (`12345`) reads
    // as the text the converted bag of the deleted record carries.
    const asText = {
      ...record,
      properties: scalarText(record.properties) as ResourceState['properties'],
    };
    for (const key of members(asText)) if (!held.has(key)) held.set(key, holder);
  }
  return held;
}

/**
 * go-to-k/cdkd#7395: point the surviving record `logicalId` at the id AWS
 * minted when a delete moved the object it holds
 * (`StackRecordsView.recordMovedId`). `false` when no bound view can, and
 * for a retained holder leaving state (a destroy's, a deploy's removal).
 */
export function recordSurvivorMovedId(
  logicalId: string,
  physicalId: string,
  attributes: Readonly<Record<string, unknown>>
): boolean {
  const view = getStackRecords();
  if (view?.retainedLeaving?.(logicalId) === true) return false;
  return view?.recordMovedId?.(logicalId, physicalId, attributes) ?? false;
}

/** What a delete does with a slot a surviving record of the same id holds. */
export type SharedSlot =
  | { kind: 'delete' }
  | { kind: 'leave'; holder: string }
  | { kind: 'restore'; holder: string; properties: Record<string, unknown> }
  | { kind: 'conflict'; holder: string };

/**
 * go-to-k/cdkd#7372: whether a delete of the slot `physicalId` names (and
 * `sameSlot` confirms, where the id is not a lossless key) (an
 * upsert keyed on it, such as `PutFunctionEventInvokeConfig`) may remove it,
 * given the other surviving records naming the same slot. The rules of
 * {@link sharedPolicyTarget}, over the whole property bag:
 *
 * - No holder: `delete`.
 * - A holder recording the deleted record's properties, or written by this
 *   very deploy (its write came last): `leave`.
 * - Otherwise the slot may carry the deleted record's write (a rollback
 *   deleting the CREATE that overwrote it): `restore` the holder's recorded
 *   properties, unless they hold an unresolved or redacted value or holders
 *   disagree: `conflict`, which the caller reports and leaves.
 */
export function sharedSlot(
  resourceType: string,
  logicalId: string,
  physicalId: string,
  deletedProperties: Record<string, unknown> | undefined,
  sameSlot: (record: ResourceState) => boolean = () => true
): SharedSlot {
  const holding = otherSurvivingRecordsOfType(resourceType, logicalId).filter(
    ([, record]) => record.physicalId === physicalId && sameSlot(record)
  );
  if (holding.length === 0) return { kind: 'delete' };
  const deleted = comparableBag(deletedProperties ?? {});
  for (const [holder, record] of holding) {
    // go-to-k/cdkd#8038: one representation on both sides; the deleted bag is
    // converted, a holder an older cdkd wrote is not.
    if (isDeepStrictEqual(comparableBag(record.properties ?? {}), deleted)) {
      return { kind: 'leave', holder };
    }
  }
  const fresh = getStackRecords()?.writtenFreshThisRun;
  for (const [holder] of holding) {
    if (fresh?.(holder) === true) return { kind: 'leave', holder };
  }
  const [holder, record] = holding[0]!;
  const properties = record.properties ?? {};
  // Records against records: no boolean fold, so holders differing in a
  // string's case still conflict rather than restore one over the other.
  const agree = holding.every(([, other]) =>
    isDeepStrictEqual(scalarText(other.properties ?? {}), scalarText(properties))
  );
  return !agree || holdsUnresolvedValue(properties)
    ? { kind: 'conflict', holder }
    : { kind: 'restore', holder, properties };
}

/**
 * go-to-k/cdkd#7372: settle the slot a delete would remove when other
 * surviving records name it too ({@link sharedSlot}). `delete`: no holder,
 * the caller deletes. `left`: the slot is the holder's. `restored`: it was
 * put back to the holder's recorded properties (`putBack`). `conflict`:
 * nothing was written, and a warning names the remedy. The lines name logical
 * ids only: a physical id can spell a secret-derived name.
 */
export async function settleSharedSlot(input: {
  label: string;
  logicalId: string;
  physicalId: string;
  resourceType: string;
  deletedProperties: Record<string, unknown> | undefined;
  putBack: (properties: Record<string, unknown>) => Promise<void>;
  logger: { info(message: string): void; warn(message: string): void };
  /** Narrows the same-id holders where the id is not a lossless key. */
  sameSlot?: (record: ResourceState) => boolean;
}): Promise<'delete' | 'left' | 'restored' | 'conflict'> {
  const slot = sharedSlot(
    input.resourceType,
    input.logicalId,
    input.physicalId,
    input.deletedProperties,
    input.sameSlot
  );
  const { label, logicalId } = input;
  switch (slot.kind) {
    case 'delete':
      return 'delete';
    case 'leave':
      input.logger.info(
        safeMsg`${label} ${logicalId}: ${slot.holder} of this stack names the same ${label}, so it was left in place`
      );
      return 'left';
    case 'restore':
      await input.putBack(slot.properties);
      input.logger.info(
        safeMsg`${label} ${logicalId}: ${slot.holder} of this stack names the same ${label}, so it was put back to what ${slot.holder} declares`
      );
      return 'restored';
    case 'conflict':
      input.logger.warn(
        safeMsg`${label} ${logicalId}: ${slot.holder} of this stack names the same ${label}, but its recorded properties are redacted or differ from another holder's, so it was left as it is: set it to what this stack declares by hand.`
      );
      return 'conflict';
  }
}

/** What a delete does with a target (a queue, a topic) other records may hold. */
export type SharedPolicyTarget =
  | { kind: 'clear' }
  | { kind: 'leave'; holder: string }
  | { kind: 'restore'; holder: string; document: unknown }
  | { kind: 'conflict'; holder: string };

/**
 * go-to-k/cdkd#7371: whether a policy delete may clear `target`, the one
 * policy slot of a queue or topic, given the surviving records `holders` that
 * wrote it too (`written` reads a record's written targets).
 *
 * - No holder: `clear`, the pre-#7371 behaviour.
 * - A holder recording the same document (IAM-equivalent, `policyContentKey`)
 *   as the deleted record: `leave`. Whichever wrote last, the slot carries
 *   what the holder declares, so clearing it would strip the holder.
 * - A holder written by this very deploy (`writtenFreshThisRun`): `leave`.
 *   Its write came after the deleted record's, which an earlier deploy made,
 *   so the slot carries the holder's document.
 * - Any other holder: `restore` its recorded document. Two documents share
 *   one slot, and which one it carries is unknown (a read may be stale: SQS
 *   propagates a policy in up to 60 seconds). Clearing would strip the holder
 *   and leaving it may keep the deleted record's grant, so the slot is put
 *   back to what the surviving record declares. A rollback that deletes two
 *   of its own creates on one slot restores the second's document for the
 *   first, then clears it for the last holder.
 * - A holder whose document holds an unresolved or redacted value cannot be
 *   restored, and holders recording different documents cannot all be:
 *   `conflict`, which the caller reports and leaves.
 *
 * A document holding an unresolved or redacted value never compares equal.
 */
export function sharedPolicyTarget(input: {
  target: string;
  holders: ReadonlyArray<readonly [string, ResourceState]>;
  written: (record: ResourceState) => readonly string[];
  deletedDocument: unknown;
  partition: string | undefined;
}): SharedPolicyTarget {
  const holding = input.holders.filter(([, record]) =>
    input.written(record).includes(input.target)
  );
  if (holding.length === 0) return { kind: 'clear' };
  const deletedKey = documentKey(input.deletedDocument, input.partition);
  for (const [holder, record] of holding) {
    const key = documentKey(record.properties?.['PolicyDocument'], input.partition);
    if (deletedKey !== undefined && key === deletedKey) return { kind: 'leave', holder };
  }
  const fresh = getStackRecords()?.writtenFreshThisRun;
  for (const [holder] of holding) {
    if (fresh?.(holder) === true) return { kind: 'leave', holder };
  }
  const [holder, record] = holding[0]!;
  const document = record.properties?.['PolicyDocument'];
  const key = documentKey(document, input.partition);
  // Two holders declaring different documents: putting back either strips
  // the other's statements.
  const agree = holding.every(
    ([, other]) => documentKey(other.properties?.['PolicyDocument'], input.partition) === key
  );
  return key === undefined || !agree
    ? { kind: 'conflict', holder }
    : { kind: 'restore', holder, document };
}

function documentKey(document: unknown, partition: string | undefined): string | undefined {
  if (document === undefined || document === null || holdsUnresolvedValue(document)) {
    return undefined;
  }
  return policyContentKey(document, partition);
}

/** What {@link settleSharedPolicyTarget} did with a target. */
export type SharedPolicySettlement = 'clear' | 'left' | 'restored' | 'conflict';

/**
 * go-to-k/cdkd#7371: settle one queue / topic a policy delete would clear,
 * when other surviving records of the stack wrote it too
 * ({@link sharedPolicyTarget}). `clear`: no holder, the caller clears it.
 * `left`: the slot is the holder's (same document, or written this deploy).
 * `restored`: it was put back to the holder's recorded document (`putBack`,
 * which handles a gone queue / topic as the clear does). `conflict`: the
 * holder's document is redacted, or holders disagree, so nothing was
 * written; a warning names the remedy (`remedy`, absent for a failed
 * create's entry, which has no state record).
 */
export async function settleSharedPolicyTarget(input: {
  label: string;
  noun: string;
  target: string;
  logicalId: string;
  resourceType: string;
  deletedDocument: unknown;
  written: (record: ResourceState) => readonly string[];
  partition: () => Promise<string | undefined>;
  putBack: (document: unknown, holder: string) => Promise<void>;
  logger: { info(message: string): void; warn(message: string): void };
  remedy: string | undefined;
}): Promise<SharedPolicySettlement> {
  const holders = otherSurvivingRecordsOfType(input.resourceType, input.logicalId);
  if (holders.length === 0) return 'clear';
  const shared = sharedPolicyTarget({
    target: input.target,
    holders,
    written: input.written,
    deletedDocument: input.deletedDocument,
    partition: await input.partition(),
  });
  const { label, noun, target, logicalId } = input;
  switch (shared.kind) {
    case 'clear':
      return 'clear';
    case 'leave':
      input.logger.info(
        safeMsg`${label} ${logicalId}: ${noun} ${target} is also held by ${shared.holder} of this stack, so its policy was left in place`
      );
      return 'left';
    case 'restore':
      await input.putBack(shared.document, shared.holder);
      input.logger.info(
        safeMsg`${label} ${logicalId}: ${noun} ${target} is also held by ${shared.holder} of this stack, so its policy was put back to the one ${shared.holder} declares`
      );
      return 'restored';
    case 'conflict':
      input.logger.warn(
        safeMsg`${label} ${logicalId}: ${noun} ${target} was also written by ${shared.holder} of this stack, whose recorded document is redacted or differs from another holder's, so the ${noun} was left as it is: set it to what this stack declares by hand` +
          (input.remedy === undefined
            ? ''
            : safeMsg`, then drop this record with ${input.remedy}`) +
          '.'
      );
      return 'conflict';
  }
}
