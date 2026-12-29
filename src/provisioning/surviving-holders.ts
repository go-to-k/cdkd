import { isDeepStrictEqual } from 'node:util';
import { getStackRecords } from '../deployment/stack-records-scope.js';
import type { ResourceState } from '../types/state.js';
import { safeMsg } from '../utils/display-safe.js';
import { holdsUnresolvedValue, policyContentKey } from './policy-document-content.js';
import { comparableBag, scalarText } from './comparable-scalars.js';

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
  return otherSurvivingRecordsOfType(resourceType, logicalId).find(
    ([, record]) => record.physicalId === physicalId && accept(record)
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
 * Members a record being written right now declares; ask inside `inMemberTurn`. A write not resolved
 * yet counts with what its record holds: its update sends only what that record lacks.
 */
export function membersDeclaredInFlight(
  resourceType: string,
  logicalId: string,
  members: (properties: Record<string, unknown>) => readonly string[]
): Map<string, string> {
  const declared = new Map<string, string>();
  const view = getStackRecords();
  const recorded = new Map(view?.recorded?.() ?? []);
  for (const sibling of view?.inFlight?.() ?? []) {
    if (sibling.logicalId === logicalId || sibling.resourceType !== resourceType) continue;
    const old = recorded.get(sibling.logicalId);
    const properties =
      sibling.properties() ?? (old?.resourceType === resourceType ? old.properties : undefined);
    if (properties === undefined) continue;
    const named = members(scalarText(properties) as Record<string, unknown>);
    for (const key of named) if (!declared.has(key)) declared.set(key, sibling.logicalId);
  }
  return declared;
}

export function memberHeldElsewhere(
  resourceType: string,
  logicalId: string,
  member: string,
  members: (properties: Record<string, unknown>) => readonly string[]
): string | undefined {
  return (
    membersDeclaredInFlight(resourceType, logicalId, members).get(member) ??
    membersHeldBySurvivors(resourceType, logicalId, (record) =>
      members(record.properties ?? {})
    ).get(member)
  );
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
  const holding = otherSurvivingRecordsOfType(resourceType, logicalId).filter(
    ([, record]) => record.physicalId === physicalId && sameSlot(record)
  );
  if (holding.length === 0) return { kind: 'delete' };
  const deleted = comparableBag(deletedProperties ?? {});
  for (const [holder, record] of holding) {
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
