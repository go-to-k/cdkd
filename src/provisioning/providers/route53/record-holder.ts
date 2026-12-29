import { ChangeResourceRecordSetsCommand, type Change } from '@aws-sdk/client-route-53';
import type { ResourceState } from '../../../types/state.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { createMaskedLogSinks } from '../../masked-retry-logger.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { otherSurvivingRecordsOfType, slotAmong } from '../../surviving-holders.js';
import type { Route53Provider } from '../route53-provider.js';
import { changeIdOf, waitForRoute53ChangeInsync } from './change-wait.js';
import {
  groupRecordSets,
  parseRecordSetGroupCompositeId,
  recordBag,
  recordSetKey,
} from './record-set-group-shape.js';
import {
  bareHostedZoneId,
  HostedZoneNameNotFoundError,
  parseRecordSetCompositeId,
} from './shared.js';

const RECORD_SET_TYPE = 'AWS::Route53::RecordSet';
const RECORD_SET_GROUP_TYPE = 'AWS::Route53::RecordSetGroup';

type Holder = readonly [string, ResourceState];

async function holderZone(
  provider: Route53Provider,
  [holder, state]: Holder,
  member: Record<string, unknown>
): Promise<string | undefined> {
  const group = state.properties ?? {};
  const declared = member['HostedZoneId'] ?? group['HostedZoneId'];
  if (typeof declared === 'string' && declared !== '') return bareHostedZoneId(declared);
  const recorded =
    state.resourceType === RECORD_SET_GROUP_TYPE
      ? parseRecordSetGroupCompositeId(state.physicalId, holder)
      : parseRecordSetCompositeId(state.physicalId);
  if (recorded) return bareHostedZoneId(recorded.hostedZoneId);
  try {
    // A record migrated from CloudFormation can name its zone by HostedZoneName alone.
    return bareHostedZoneId(
      await provider.resolveHostedZoneId(
        { HostedZoneName: member['HostedZoneName'] ?? group['HostedZoneName'] },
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

/** The stack's other surviving records naming the same record set, each narrowed to that member. */
export async function recordSetHolders(
  provider: Route53Provider,
  logicalId: string,
  hostedZoneId: string,
  record: Record<string, unknown>
): Promise<Holder[]> {
  const key = recordSetKey(record);
  if (key === undefined) return [];
  const zone = bareHostedZoneId(hostedZoneId);
  const holders: Holder[] = [];
  for (const type of [RECORD_SET_TYPE, RECORD_SET_GROUP_TYPE]) {
    for (const entry of otherSurvivingRecordsOfType(type, logicalId)) {
      const [holder, state] = entry;
      const properties = state.properties ?? {};
      const grouped = type === RECORD_SET_GROUP_TYPE ? groupRecordSets(properties) : undefined;
      const members =
        grouped === undefined ? [properties] : 'records' in grouped ? grouped.records : [];
      for (const member of members) {
        if (recordSetKey(member) !== key) continue;
        if ((await holderZone(provider, entry, member)) !== zone) continue;
        holders.push([holder, { ...state, properties: recordBag(member) }]);
      }
    }
  }
  return holders;
}

/**
 * Two records can name one record set: `deleteExisting` deletes the live one before the renamed
 * construct creates its own. Undefined when nobody else names it, so a DELETE is right; otherwise
 * no DELETE may be sent, and `putBack` restores what the surviving record declares.
 */
export async function heldRecordSet(
  provider: Route53Provider,
  logicalId: string,
  hostedZoneId: string,
  record: Record<string, unknown>
): Promise<{ putBack?: Change } | undefined> {
  const holding = await recordSetHolders(provider, logicalId, hostedZoneId, record);
  const slot = slotAmong(holding, recordBag(record));
  switch (slot.kind) {
    case 'delete':
      return undefined;
    case 'leave':
      provider.logger.debug(
        safeMsg`Route 53 record set ${logicalId}: ${slot.holder} of this stack names the same record set, so it was left in place`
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
        safeMsg`Route 53 record set ${logicalId}: ${slot.holder} of this stack names the same record set, but its recorded properties are redacted or differ from another holder's, so it was left as it is: set it to what this stack declares by hand.`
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
  const held = await heldRecordSet(provider, logicalId, hostedZoneId, record);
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
