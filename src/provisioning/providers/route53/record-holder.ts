import {
  ChangeResourceRecordSetsCommand,
  type Change,
  type ResourceRecordSet,
} from '@aws-sdk/client-route-53';
import { getPriorAttempts } from '../../../deployment/prior-attempt-scope.js';
import { SECRET_MASK } from '../../../deployment/secret-redaction/pairs.js';
import {
  awaitInFlightSibling,
  getStackRecords,
  withStackRecords,
} from '../../../deployment/stack-records-scope.js';
import { treeRecordsFor } from '../../../deployment/stack-tree-records.js';
import { injectiveKey } from '../../../state/record-keys.js';
import type { ResourceState } from '../../../types/state.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { createMaskedLogSinks } from '../../masked-retry-logger.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { holderShown, slotAmong } from '../../surviving-holders.js';
import { holdsUnresolvedValue } from '../../policy-document-content.js';
import type { Route53Provider } from '../route53-provider.js';
import { changeIdOf, waitForRoute53ChangeInsync } from './change-wait.js';
import {
  groupRecordSets,
  parseRecordSetGroupCompositeId,
  recordBag,
  recordSetKey,
  sameRecordSet,
} from './record-set-group-shape.js';
import {
  bareHostedZoneId,
  HostedZoneNameNotFoundError,
  parseRecordSetCompositeId,
} from './shared.js';

const RECORD_SET_TYPE = 'AWS::Route53::RecordSet';
const RECORD_SET_GROUP_TYPE = 'AWS::Route53::RecordSetGroup';
const RECORD_TYPES: ReadonlySet<string> = new Set([RECORD_SET_TYPE, RECORD_SET_GROUP_TYPE]);

type Holder = readonly [string, ResourceState];

/** `undefined`: the zone is gone. `null`: the record holds only a masked zone. */
async function holderZone(
  provider: Route53Provider,
  [holder, state]: Holder,
  member: Record<string, unknown>
): Promise<string | undefined | null> {
  const group = state.properties ?? {};
  const declared = member['HostedZoneId'] ?? group['HostedZoneId'];
  const masked = isRedactedRecordedValue(declared);
  if (!masked && typeof declared === 'string' && declared !== '') return bareHostedZoneId(declared);
  if (state.resourceType === RECORD_SET_GROUP_TYPE) {
    // Another stack's record is named `P~C/<logical id>`.
    const logicalId = holder.slice(holder.indexOf('/') + 1);
    const recorded = parseRecordSetGroupCompositeId(state.physicalId, logicalId);
    if (recorded) return bareHostedZoneId(recorded.hostedZoneId);
  } else {
    const recorded = parseRecordSetCompositeId(state.physicalId);
    if (recorded && provider.compositeAgreesWithTemplate(recorded, member)) {
      return bareHostedZoneId(recorded.hostedZoneId);
    }
  }
  const zoneName = member['HostedZoneName'] ?? group['HostedZoneName'];
  if (masked || isRedactedRecordedValue(zoneName)) return null;
  try {
    // A record migrated from CloudFormation can name its zone by HostedZoneName alone.
    return bareHostedZoneId(
      await provider.resolveHostedZoneId(
        { HostedZoneName: zoneName },
        holder,
        state.resourceType,
        state.physicalId,
        { requireUnambiguousZoneName: true }
      )
    );
  } catch (error) {
    if (error instanceof HostedZoneNameNotFoundError) return undefined;
    throw error;
  }
}

/** The record as this holder declares it, when it names the record set `key` of `zone`. */
async function heldMember(
  provider: Route53Provider,
  entry: Holder,
  zone: string,
  key: string
): Promise<Holder | undefined> {
  const [holder, state] = entry;
  const properties = state.properties ?? {};
  let members: Record<string, unknown>[] = [properties];
  if (state.resourceType === RECORD_SET_GROUP_TYPE) {
    const grouped = groupRecordSets(properties);
    members = 'records' in grouped ? grouped.records : [];
  }
  for (const member of members) {
    if (recordSetKey(member) !== key) continue;
    const held = await holderZone(provider, entry, member);
    if (held === zone) return [holder, { ...state, properties: recordBag(member) }];
    // Kept masked, so it is never written back.
    if (held === null) {
      return [
        holder,
        { ...state, properties: { ...recordBag(member), HostedZoneId: SECRET_MASK } },
      ];
    }
  }
  return undefined;
}

/** The stack's other surviving records naming the same record set, each narrowed to that member. */
export async function recordSetHolders(
  provider: Route53Provider,
  logicalId: string,
  resourceType: string,
  hostedZoneId: string,
  record: Record<string, unknown>,
  among: (holder: string) => boolean = () => true
): Promise<Holder[]> {
  const view = getStackRecords();
  const key = recordSetKey(record);
  if (view === undefined || key === undefined) return [];
  const zone = bareHostedZoneId(hostedZoneId);
  // A record being created may already be live, and is in no other list until it is recorded.
  for (const sibling of [...(view.inFlight?.() ?? [])]) {
    if (sibling.logicalId === logicalId || !RECORD_TYPES.has(sibling.resourceType)) continue;
    const properties = sibling.properties();
    if (properties === undefined) {
      // Which record it will write is not known yet.
      await awaitInFlightSibling(view, logicalId, sibling);
      continue;
    }
    const writing = { resourceType: sibling.resourceType, physicalId: '', properties };
    const entry: Holder = [sibling.logicalId, writing as unknown as ResourceState];
    if ((await heldMember(provider, entry, zone, key)) !== undefined) {
      await awaitInFlightSibling(view, logicalId, sibling);
    }
  }
  const holders: Holder[] = [];
  for (const entry of [...(view.replacing ? [view.replacing] : []), ...view.survivors()]) {
    const [holder, state] = entry;
    if (!RECORD_TYPES.has(state.resourceType) || !among(holder)) continue;
    // Under its own id, a record of the other type is what replaced this one.
    if (holder === logicalId && state.resourceType === resourceType) continue;
    const held = await heldMember(provider, entry, zone, key);
    if (held !== undefined) holders.push(held);
  }
  return holders;
}

/**
 * Who a rollback finds under a name it writes: `taken` by a record whose own delete comes later, so
 * it may be written over; `kept` by one the rollback leaves; else `free`.
 */
async function nameInRollback(
  ...args: Parameters<typeof nameInTree>
): Promise<'free' | 'taken' | 'kept'> {
  const view = getStackRecords();
  // A re-create is not sent through the check that brings the other stacks' records.
  const tree =
    view?.replaying === true && view.own === undefined
      ? await treeRecordsFor(RECORD_SET_TYPE, 'sdk')
      : view;
  return withStackRecords(tree, () => nameInTree(...args));
}

async function nameInTree(
  provider: Route53Provider,
  logicalId: string,
  resourceType: string,
  hostedZoneId: string,
  record: Record<string, unknown>
): Promise<'free' | 'taken' | 'kept'> {
  const holders = await recordSetHolders(provider, logicalId, resourceType, hostedZoneId, record);
  const view = getStackRecords();
  if (holders.length === 0) {
    const key = recordSetKey(record);
    if (key === undefined) return 'free';
    const zone = bareHostedZoneId(hostedZoneId);
    if (view?.leftByRollback?.has(injectiveKey(zone, key))) return 'taken';
    for (const entry of view?.undoneElsewhere?.() ?? []) {
      if (!RECORD_TYPES.has(entry[1].resourceType)) continue;
      const held = await heldMember(provider, entry, zone, key);
      if (held !== undefined && held[1].properties?.['HostedZoneId'] !== SECRET_MASK)
        return 'taken';
    }
    return 'free';
  }
  const kept = view?.keptByReplay;
  // A zone known only as a mask is not proof that the live record is the stack's.
  return holders.some(
    ([holder, { properties, deletionPolicy }]) =>
      kept?.(holder) === true ||
      // `keptByReplay` knows only this stack's records.
      (holder.includes('/') && deletionPolicy === 'Retain') ||
      properties?.['HostedZoneId'] === SECRET_MASK
  )
    ? 'kept'
    : 'taken';
}

/**
 * Whether a value-only revert must leave the record: another one, kept by this rollback, names it and
 * declares something else.
 */
export async function leftToKeptHolder(
  restored: ResourceRecordSet,
  ...args: Parameters<typeof nameInRollback>
): Promise<boolean> {
  const { keptByReplay, revertedByReplay } = getStackRecords() ?? {};
  if (keptByReplay === undefined) return false;
  const holders = await recordSetHolders(
    ...args,
    (lid) => keptByReplay(lid) && revertedByReplay?.(lid) !== true
  );
  const [provider, logicalId] = args;
  // A zone known only as a mask is no proof that it is the same record.
  const keeper = holders.find(
    ([, { properties = {} }]) =>
      properties['HostedZoneId'] !== SECRET_MASK &&
      (holdsUnresolvedValue(properties) ||
        !sameRecordSet(provider.buildResourceRecordSet(recordBag(properties)), restored))
  );
  if (keeper === undefined) return false;
  provider.logger.warn(
    safeMsg`Route 53 record set ${logicalId}: ${keeper[0]} names the same record set and this rollback keeps it, so the record was left as it is.`
  );
  return true;
}

export async function takesBackRecordSet(
  ...args: Parameters<typeof nameInRollback>
): Promise<boolean> {
  return (await nameInRollback(...args)) === 'taken';
}

/** Whether an attempt of this resource that did not finish may have written `desired`. */
export async function ownEarlierWriteMayHold(
  logicalId: string,
  key: string | undefined,
  desired: ResourceRecordSet,
  provider: Route53Provider,
  recordsOf: (bag: Record<string, unknown>) => readonly Record<string, unknown>[]
): Promise<boolean> {
  const lookup = getPriorAttempts(logicalId);
  if (!lookup) return false;
  if (lookup.possiblyLanded()) return true;
  let bags: ReadonlyArray<Record<string, unknown>>;
  try {
    bags = await lookup.attempts();
  } catch {
    return false;
  }
  return bags.some((bag) =>
    recordsOf(bag).some(
      (r) =>
        recordSetKey(r) === key &&
        sameRecordSet(provider.buildResourceRecordSet(recordBag(r)), desired)
    )
  );
}

/** How a renamed record set writes its new name: a CREATE, unless the live record is the stack's. */
export async function newNameAction(
  provider: Route53Provider,
  record: Record<string, unknown>,
  desired: ResourceRecordSet,
  input: {
    logicalId: string;
    resourceType: string;
    hostedZoneId: string;
    replaying: boolean;
    oldName: 'live' | 'held' | 'gone';
  }
): Promise<'CREATE' | 'UPSERT'> {
  const { logicalId, resourceType, hostedZoneId } = input;
  const { oldName } = input;
  // With the old name gone, an earlier attempt already swapped the two.
  const unlessTaken = oldName === 'gone' ? 'UPSERT' : 'CREATE';
  if (input.replaying) {
    const name = await nameInRollback(provider, logicalId, resourceType, hostedZoneId, record);
    if (name === 'free') return unlessTaken;
    return name === 'taken' ? 'UPSERT' : 'CREATE';
  }
  // With the old name held, its absence no longer tells a repeated attempt from the first.
  if (oldName !== 'held') return unlessTaken;
  const key = recordSetKey(record);
  if (!(await ownEarlierWriteMayHold(logicalId, key, desired, provider, (bag) => [bag]))) {
    return 'CREATE';
  }
  const live = await provider.findLiveRecordSet(hostedZoneId, record);
  return live !== undefined && sameRecordSet(live, desired) ? 'UPSERT' : 'CREATE';
}

/**
 * Two records can name one record set: `deleteExisting` deletes the live one before the renamed
 * construct creates its own. Undefined when nobody else names it, so a DELETE is right; otherwise
 * no DELETE may be sent, and `putBack` restores what the surviving record declares.
 */
export async function heldRecordSet(
  provider: Route53Provider,
  logicalId: string,
  resourceType: string,
  hostedZoneId: string,
  record: Record<string, unknown>
): Promise<{ putBack?: Change } | undefined> {
  const holding = await recordSetHolders(provider, logicalId, resourceType, hostedZoneId, record);
  const slot = slotAmong(holding, recordBag(record));
  const key = recordSetKey(record);
  if (slot.kind !== 'delete' && key !== undefined) {
    getStackRecords()?.leftByRollback?.add(injectiveKey(bareHostedZoneId(hostedZoneId), key));
  }
  switch (slot.kind) {
    case 'delete':
      return undefined;
    case 'leave':
      provider.logger.debug(
        safeMsg`Route 53 record set ${logicalId}: ${holderShown(slot.holder)} names the same record set, so it was left in place`
      );
      return {};
    case 'restore':
      return {
        putBack: {
          Action: 'UPSERT',
          ResourceRecordSet: provider.buildResourceRecordSet(slot.properties),
        },
      };
    case 'conflict':
      provider.logger.warn(
        safeMsg`Route 53 record set ${logicalId}: ${holderShown(slot.holder)} names the same record set, but its recorded properties are redacted or differ from another holder's, so it was left as it is: set it to what this stack declares by hand.`
      );
      return {};
  }
}

/** The delete of a record another surviving record names. False when the caller must delete it. */
export async function settleHeldRecordSet(
  provider: Route53Provider,
  input: {
    logicalId: string;
    physicalId: string;
    resourceType: string;
    hostedZoneId: string;
    record: Record<string, unknown>;
    context: DeleteContext | undefined;
  }
): Promise<boolean> {
  const { logicalId, physicalId, resourceType, hostedZoneId, record, context } = input;
  const held = await heldRecordSet(provider, logicalId, resourceType, hostedZoneId, record);
  if (held === undefined) return false;
  if (held.putBack === undefined) return true;
  const client = provider.getClient();
  assertRegionMatch(
    await client.config.region(),
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId
  );
  const sent = await client.send(
    new ChangeResourceRecordSetsCommand({
      HostedZoneId: hostedZoneId,
      ChangeBatch: { Changes: [held.putBack] },
    })
  );
  await waitForRoute53ChangeInsync(
    client,
    changeIdOf(sent),
    `record set ${logicalId}`,
    createMaskedLogSinks(provider.logger, context?.maskSecrets)
  );
  return true;
}
