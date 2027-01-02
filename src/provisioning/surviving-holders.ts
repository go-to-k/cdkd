import { isDeepStrictEqual } from 'node:util';
import { throwIfDeadlineExpired } from '../deployment/resource-deadline.js';
import { physicalIdKey } from '../deployment/replacement-name-holder/name-keys.js';
import { holdsMaskLeaf } from '../deployment/secret-redaction/recorded-secrecy.js';
import {
  awaitInFlightSibling,
  getStackRecords,
  type InFlightWrite,
} from '../deployment/stack-records-scope.js';
import type { ResourceState } from '../types/state.js';
import { safeMsg } from '../utils/display-safe.js';
import { holdsUnresolvedValue, policyContentKey } from './policy-document-content.js';
import { comparableBag, scalarText } from './comparable-scalars.js';
import { inMemberTurn, memberWrittenBy } from './member-turn.js';
import { sgCidrKey } from './sg-rule-identity.js';

/** Another stack of the nested tree is named in the id itself (`P~C/X`). */
export function holderShown(holder: string): string {
  return holder.includes('/') ? holder : `${holder} of this stack`;
}

/** One key per resource: AWS stores one case of some names, and one spelling of a route's CIDR. */
export function comparableId(resourceType: string, physicalId: string): string {
  if (resourceType !== 'AWS::EC2::Route') return physicalIdKey(resourceType, physicalId);
  const [table, ...destination] = physicalId.split('|');
  return `${table}|${String(sgCidrKey(destination.join('|')))}`;
}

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

export function survivingHolderOfPhysicalId(
  resourceType: string,
  logicalId: string,
  physicalId: string,
  accept: (record: ResourceState) => boolean = () => true
): readonly [string, ResourceState] | undefined {
  const id = comparableId(resourceType, physicalId);
  return otherSurvivingRecordsOfType(resourceType, logicalId).find(
    ([, record]) => comparableId(resourceType, record.physicalId) === id && accept(record)
  );
}

export function membersHeldBySurvivors(
  resourceType: string,
  logicalId: string,
  members: (record: ResourceState) => readonly string[]
): Map<string, string> {
  const held = new Map<string, string>();
  for (const [holder, record] of otherSurvivingRecordsOfType(resourceType, logicalId)) {
    const asText = {
      ...record,
      properties: scalarText(record.properties) as ResourceState['properties'],
    };
    for (const key of members(asText)) if (!held.has(key)) held.set(key, holder);
  }
  return held;
}

/**
 * Runs a removal in its member's turn, once no record that may keep the member is being written
 * without having sent its write: that write may never come. It waits outside the turn, which such
 * a write needs, and looks again inside: one may have started since.
 */
export async function inRemovalTurn(
  resourceType: string,
  logicalId: string,
  member: string,
  members: (properties: Record<string, unknown>) => readonly string[],
  remove: () => Promise<void>
): Promise<void> {
  const view = getStackRecords();
  const waitedFor = new Set<string>();
  // The list readers leave masked entries out, so ask the bag.
  const mayName = (bag: Record<string, unknown> | undefined): boolean =>
    holdsUnresolvedValue(bag) ||
    members(scalarText(bag ?? {}) as Record<string, unknown>).includes(member);
  const unsentHolder = (): InFlightWrite | undefined => {
    const recorded = new Map(view?.recorded?.() ?? []);
    return [...(view?.inFlight?.() ?? [])].find((sibling) => {
      const old = recorded.get(sibling.logicalId);
      return (
        sibling.logicalId !== logicalId &&
        sibling.resourceType === resourceType &&
        !waitedFor.has(sibling.logicalId) &&
        old?.resourceType === resourceType &&
        mayName(old.properties) &&
        (sibling.properties() === undefined || mayName(sibling.properties())) &&
        !memberWrittenBy(resourceType, member, sibling.logicalId)
      );
    });
  };
  for (let removed = false; !removed;) {
    const holder = unsentHolder();
    if (view !== undefined && holder !== undefined) {
      waitedFor.add(holder.logicalId);
      await awaitInFlightSibling(view, logicalId, holder);
      throwIfDeadlineExpired();
      continue;
    }
    removed = await inMemberTurn(resourceType, member, async () => {
      if (unsentHolder() !== undefined) return false;
      await remove();
      return true;
    });
  }
}

/** The record being written right now that already sent its write to `member`; ask in its turn. */
export function memberWriterInFlight(
  resourceType: string,
  logicalId: string,
  member: string
): string | undefined {
  for (const { logicalId: sibling } of getStackRecords()?.inFlight?.() ?? []) {
    if (sibling !== logicalId && memberWrittenBy(resourceType, member, sibling)) return sibling;
  }
  return undefined;
}

/**
 * For an update that sends only what its record lacks and itself removes what it drops: a record
 * being written also holds what it recorded, unless it is known to drop it.
 */
export function memberHeldElsewhere(
  resourceType: string,
  logicalId: string,
  member: string,
  members: (properties: Record<string, unknown>) => readonly string[]
): string | undefined {
  const names = (bag: Record<string, unknown> | undefined): boolean =>
    bag !== undefined && members(scalarText(bag) as Record<string, unknown>).includes(member);
  const writer = memberWriterInFlight(resourceType, logicalId, member);
  if (writer !== undefined) return writer;
  const view = getStackRecords();
  const recorded = new Map(view?.recorded?.() ?? []);
  for (const sibling of view?.inFlight?.() ?? []) {
    if (sibling.logicalId === logicalId || sibling.resourceType !== resourceType) continue;
    const old = recorded.get(sibling.logicalId);
    if (old?.resourceType !== resourceType || !names(old.properties)) continue;
    const wanted = sibling.properties();
    if (wanted === undefined || names(wanted)) return sibling.logicalId;
  }
  return membersHeldBySurvivors(resourceType, logicalId, (record) =>
    members(record.properties ?? {})
  ).get(member);
}

export function recordSurvivorMovedId(
  logicalId: string,
  physicalId: string,
  attributes: Readonly<Record<string, unknown>>
): boolean {
  const view = getStackRecords();
  if (view?.retainedLeaving?.(logicalId) === true) return false;
  return view?.recordMovedId?.(logicalId, physicalId, attributes) ?? false;
}

export type SharedSlot =
  | { kind: 'delete' }
  | { kind: 'leave'; holder: string }
  | { kind: 'restore'; holder: string; properties: Record<string, unknown> }
  | { kind: 'conflict'; holder: string };

export function sharedSlot(
  resourceType: string,
  logicalId: string,
  physicalId: string,
  deletedProperties: Record<string, unknown> | undefined,
  sameSlot: (record: ResourceState) => boolean = () => true
): SharedSlot {
  const id = comparableId(resourceType, physicalId);
  const holding = otherSurvivingRecordsOfType(resourceType, logicalId).filter(
    ([, record]) => comparableId(resourceType, record.physicalId) === id && sameSlot(record)
  );
  return slotAmong(holding, deletedProperties);
}

/** For a type whose physical id does not spell the slot whole: the caller finds who holds it. */
export function slotAmong(
  holding: ReadonlyArray<readonly [string, ResourceState]>,
  deletedProperties: Record<string, unknown> | undefined
): SharedSlot {
  if (holding.length === 0) return { kind: 'delete' };
  const deleted = comparableBag(deletedProperties ?? {});
  for (const [holder, record] of holding) {
    // Two masks do not show that two values are equal.
    if (holdsMaskLeaf(record.properties)) continue;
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
  // No boolean fold: holders differing only in a string's case must still conflict.
  const agree = holding.every(([, other]) =>
    isDeepStrictEqual(scalarText(other.properties ?? {}), scalarText(properties))
  );
  return !agree || holdsUnresolvedValue(properties)
    ? { kind: 'conflict', holder }
    : { kind: 'restore', holder, properties };
}

/** Log logical ids only: a physical id can spell a secret-derived name. */
export async function settleSharedSlot(input: {
  label: string;
  logicalId: string;
  physicalId: string;
  resourceType: string;
  deletedProperties: Record<string, unknown> | undefined;
  putBack: (properties: Record<string, unknown>) => Promise<void>;
  logger: { info(message: string): void; warn(message: string): void };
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
        safeMsg`${label} ${logicalId}: ${holderShown(slot.holder)} names the same ${label}, so it was left in place`
      );
      return 'left';
    case 'restore':
      await input.putBack(slot.properties);
      input.logger.info(
        safeMsg`${label} ${logicalId}: ${holderShown(slot.holder)} names the same ${label}, so it was put back to what ${slot.holder} declares`
      );
      return 'restored';
    case 'conflict':
      input.logger.warn(
        safeMsg`${label} ${logicalId}: ${holderShown(slot.holder)} names the same ${label}, but its recorded properties are redacted or differ from another holder's, so it was left as it is: set it to what this stack declares by hand.`
      );
      return 'conflict';
  }
}

export type SharedPolicyTarget =
  | { kind: 'clear' }
  | { kind: 'leave'; holder: string }
  | { kind: 'restore'; holder: string; document: unknown }
  | { kind: 'conflict'; holder: string };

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

export type SharedPolicySettlement = 'clear' | 'left' | 'restored' | 'conflict';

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
        safeMsg`${label} ${logicalId}: ${noun} ${target} is also held by ${holderShown(shared.holder)}, so its policy was left in place`
      );
      return 'left';
    case 'restore':
      throwIfDeadlineExpired();
      await input.putBack(shared.document, shared.holder);
      input.logger.info(
        safeMsg`${label} ${logicalId}: ${noun} ${target} is also held by ${holderShown(shared.holder)}, so its policy was put back to the one ${shared.holder} declares`
      );
      return 'restored';
    case 'conflict':
      input.logger.warn(
        safeMsg`${label} ${logicalId}: ${noun} ${target} was also written by ${holderShown(shared.holder)}, whose recorded document is redacted or differs from another holder's, so the ${noun} was left as it is: set it to what this stack declares by hand` +
          (input.remedy === undefined
            ? ''
            : safeMsg`, then drop this record with ${input.remedy}`) +
          '.'
      );
      return 'conflict';
  }
}
