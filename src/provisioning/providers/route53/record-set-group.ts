import type { Route53Provider } from '../route53-provider.js';
import {
  ChangeResourceRecordSetsCommand,
  type Change,
  type ResourceRecordSet,
} from '@aws-sdk/client-route-53';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNameCollision } from '../../../deployment/retryable-errors.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import type {
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceNotFound,
  ResourceUpdateResult,
  UpdateContext,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import {
  getPriorAttempts,
  markRefusedBeforeApplying,
} from '../../../deployment/prior-attempt-scope.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { createMaskedLogSinks } from '../../masked-retry-logger.js';
import { markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { changeIdOf, waitForRoute53ChangeInsync } from './change-wait.js';
import { heldRecordSet, recordSetHolders, settleHeldRecordSet } from './record-holder.js';
import {
  redactedDeleteAddressFields,
  redactedDeleteAddressSkip,
} from '../../redacted-delete-address.js';
import {
  isZoneDisabledForMutationError,
  HostedZoneNameNotFoundError,
  isCnameConflictRefusal,
  CNAME_CONFLICT_COLLISION_NOTE,
  bareHostedZoneId,
  zoneReferenceChanged,
  recordedZoneForSwitch,
  withTemplateAliasConflicts,
} from './shared.js';
import {
  RECORD_SET_GROUP_TYPE,
  RECORD_IDENTITY_FIELDS,
  RECORD_VALUE_FIELDS,
  recordSetGroupCompositeId,
  generatedGroupName,
  parseRecordSetGroupCompositeId,
  existingGroupName,
  groupRecordSets,
  recordSetKey,
  groupZoneProperties,
  recordBag,
  groupRefusalError,
  sameRecordSet,
  updateBatchClient,
  isUnambiguousClientRefusal,
  isRecordNotFoundRefusal,
  groupSubject,
} from './record-set-group-shape.js';
import {
  desiredGroup,
  listedRecords,
  recordSetGroupCreatePreflight,
  refuseCfnGroupZoneShape,
} from './create-preflight.js';
import {
  isResourceDeadlineStop,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';

// physicalId is `<hostedZoneId>|<groupName>`, so update/delete/drift never re-resolve a
// HostedZoneName.

export async function createRecordSetGroup(
  this: Route53Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  mask: ((text: string) => string) | undefined,
  replayingState = false
): Promise<ResourceCreateResult> {
  this.logger.debug(safeMsg`Creating Route 53 record set group ${logicalId}`);

  const { records, zone } = recordSetGroupCreatePreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    replayingState
  );
  // A split-horizon name is refused even on replay: guessing would write records into the wrong
  // zone.
  const hostedZoneId = await this.resolveHostedZoneId(zone, logicalId, resourceType, undefined, {
    requireUnambiguousZoneName: true,
    subject: groupSubject,
  });
  const compositeId = recordSetGroupCompositeId(hostedZoneId, generatedGroupName(logicalId));

  // Route 53 refuses an empty change batch.
  if (records.length === 0) {
    this.logger.debug(
      safeMsg`Record set group ${logicalId} declares no records; nothing to create`
    );
    return { physicalId: compositeId, attributes: {} };
  }

  let changeId: string | undefined;
  try {
    const comment = properties['Comment'];
    const created = await this.getClient().send(
      new ChangeResourceRecordSetsCommand({
        HostedZoneId: hostedZoneId,
        ChangeBatch: {
          ...(typeof comment === 'string' && comment ? { Comment: comment } : {}),
          Changes: records.map((record): Change => ({
            Action: 'CREATE',
            ResourceRecordSet: replayingState
              ? this.buildResourceRecordSet(recordBag(record))
              : withTemplateAliasConflicts(this.buildResourceRecordSet(recordBag(record)), record),
          })),
        },
      })
    );
    changeId = changeIdOf(created);
    this.logger.debug(safeMsg`Successfully created record set group ${logicalId}: ${compositeId}`);
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    const cnameConflict = isCnameConflictRefusal(error);
    const wrapped = this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create record set group ${logicalId}` +
            `${cnameConflict ? CNAME_CONFLICT_COLLISION_NOTE : ''}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
    throw cnameConflict ? markNameCollision(wrapped) : wrapped;
  }

  try {
    await waitForRoute53ChangeInsync(
      this.getClient(),
      changeId,
      `record set group ${logicalId}`,
      createMaskedLogSinks(this.logger, mask)
    );
  } catch (error) {
    throw markCreatedBeforeFailure(error, logicalId, resourceType, compositeId);
  }
  return { physicalId: compositeId, attributes: {} };
}

async function existingGroupZone(
  this: Route53Provider,
  physicalId: string,
  zone: Record<string, unknown>,
  logicalId: string,
  resourceType: string
): Promise<string> {
  const parsed = parseRecordSetGroupCompositeId(physicalId, logicalId);
  if (parsed) return parsed.hostedZoneId;
  return this.resolveHostedZoneId(zone, logicalId, resourceType, physicalId, {
    requireUnambiguousZoneName: true,
    subject: groupSubject,
  });
}

export async function updateRecordSetGroup(
  this: Route53Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const progress = { sent: false, clientRefused: false };
  try {
    return await applyRecordSetGroupUpdate.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context,
      progress
    );
  } catch (error) {
    // A journaled failed bag is evidence this stack may have written the records, so a failure
    // that applied nothing must not become it.
    const wroteNothing = !progress.sent || progress.clientRefused;
    if (
      error instanceof Error &&
      wroteNothing &&
      getPriorAttempts(logicalId)?.possiblyLanded() !== true
    ) {
      throw markRefusedBeforeApplying(error);
    }
    throw error;
  }
}

async function applyRecordSetGroupUpdate(
  this: Route53Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined,
  progress: { sent: boolean; clientRefused: boolean }
): Promise<ResourceUpdateResult> {
  this.logger.debug(safeMsg`Updating Route 53 record set group ${logicalId}: ${physicalId}`);

  refuseCfnGroupZoneShape(
    this,
    properties,
    listedRecords(properties),
    logicalId,
    resourceType,
    physicalId,
    context?.replayingState === true || context?.desiredFromAwsReadback === true
  );
  const { records, zone } = desiredGroup(properties, logicalId, physicalId);

  const previous = groupRecordSets(previousProperties);
  if ('refusal' in previous) {
    throw groupRefusalError(
      `Record set group ${logicalId}: the recorded ${previous.refusal}, so cdkd cannot tell ` +
        `which records to remove`,
      logicalId,
      physicalId
    );
  }
  const previousByKey = new Map<string, Record<string, unknown>>();
  for (const [index, record] of previous.records.entries()) {
    const key = recordSetKey(record);
    if (key === undefined) {
      throw groupRefusalError(
        `Record set group ${logicalId}: recorded RecordSets[${index}] has no readable Name / ` +
          `Type / SetIdentifier, so cdkd cannot tell which live record it is`,
        logicalId,
        physicalId
      );
    }
    previousByKey.set(key, record);
  }

  const hostedZoneId = await existingGroupZone.call(
    this,
    physicalId,
    zone,
    logicalId,
    resourceType
  );
  const compositeId = recordSetGroupCompositeId(
    hostedZoneId,
    existingGroupName(physicalId, logicalId)
  );

  // Switching HostedZoneName/HostedZoneId is not a replacement, so resolve a name too and verify
  // it is the same zone.
  const desiredZoneId = zone['HostedZoneId'];
  let desiredZone: string | undefined =
    typeof desiredZoneId === 'string' ? desiredZoneId : undefined;
  const previousZone = groupZoneProperties(
    previousProperties,
    'refusal' in previous ? [] : previous.records
  );
  if (
    desiredZone === undefined &&
    typeof zone['HostedZoneName'] === 'string' &&
    !('refusal' in previousZone) &&
    zoneReferenceChanged(previousZone.zone, zone)
  ) {
    desiredZone = await this.resolveHostedZoneId(zone, logicalId, resourceType, physicalId, {
      requireUnambiguousZoneName: true,
      subject: groupSubject,
    });
  }
  let recordedZone = hostedZoneId;
  if (
    !parseRecordSetGroupCompositeId(physicalId, logicalId) &&
    !('refusal' in previousZone) &&
    zoneReferenceChanged(previousZone.zone, zone)
  ) {
    recordedZone = await recordedZoneForSwitch(
      this,
      previousZone.zone,
      logicalId,
      resourceType,
      physicalId,
      'Record set group'
    );
  }
  if (
    desiredZone !== undefined &&
    bareHostedZoneId(desiredZone) !== bareHostedZoneId(recordedZone)
  ) {
    throw groupRefusalError(
      `Record set group ${logicalId}: the template's hosted zone differs from the one its ` +
        `records are in (${recordedZone}). Moving a group to another zone replaces it: name ` +
        `the new zone with the key the group already uses (HostedZoneId or HostedZoneName) so ` +
        `cdkd plans the replacement`,
      logicalId,
      physicalId
    );
  }

  let changeId: string | undefined;
  try {
    const desiredKeys = new Set<string>();
    const changes: Change[] = [];
    for (const record of records) {
      const key = recordSetKey(record) as string;
      desiredKeys.add(key);
      const built = this.buildResourceRecordSet(recordBag(record));
      const stateBorne =
        context?.replayingState === true || context?.desiredFromAwsReadback === true;
      const desired = stateBorne ? built : withTemplateAliasConflicts(built, record);
      const recorded = previousByKey.get(key);
      if (recorded === undefined) {
        // CREATE, not UPSERT: never take over another owner's record; equal values alone are not
        // proof this stack wrote it.
        const live = (await ownEarlierWriteMayHold(logicalId, key, desired, this))
          ? await this.findLiveRecordSet(hostedZoneId, recordBag(record))
          : undefined;
        if (live && sameRecordSet(live, desired)) {
          this.logger.debug(
            safeMsg`Record set group ${logicalId}: an added record is already live with the desired values; not creating it again`
          );
          continue;
        }
        // A rollback writes over the record that took this name; that record's own delete comes
        // later.
        const takenOver =
          context?.replayingState === true &&
          (await recordSetHolders(this, logicalId, hostedZoneId, record)).length > 0;
        changes.push({ Action: takenOver ? 'UPSERT' : 'CREATE', ResourceRecordSet: desired });
        continue;
      }
      const before = this.buildResourceRecordSet(recordBag(recorded));
      if (JSON.stringify(before) !== JSON.stringify(desired)) {
        changes.push({ Action: 'UPSERT', ResourceRecordSet: desired });
      }
    }
    for (const [key, recorded] of previousByKey) {
      if (desiredKeys.has(key)) continue;
      const held = await heldRecordSet(this, logicalId, hostedZoneId, recorded);
      if (held) {
        if (held.putBack) changes.push(held.putBack);
        continue;
      }
      // Route 53 refuses a DELETE whose values differ from the live record, so send the live
      // record verbatim.
      const live = await this.findLiveRecordSet(hostedZoneId, recordBag(recorded));
      if (live) {
        changes.push({ Action: 'DELETE', ResourceRecordSet: live });
      } else {
        this.logger.warn(
          safeMsg`Record set group ${logicalId}: a record removed from the template was not found in ${hostedZoneId}; nothing was deleted for it`
        );
      }
    }

    if (changes.length > 0) {
      const comment = properties['Comment'];
      progress.sent = true;
      const updated = await updateBatchClient(this).send(
        new ChangeResourceRecordSetsCommand({
          HostedZoneId: hostedZoneId,
          ChangeBatch: {
            ...(typeof comment === 'string' && comment ? { Comment: comment } : {}),
            // DELETEs first: the batch is validated in order, e.g. an A must be gone before a
            // CNAME takes its name.
            Changes: [
              ...changes.filter((c) => c.Action === 'DELETE'),
              ...changes.filter((c) => c.Action !== 'DELETE'),
            ],
          },
        })
      );
      changeId = changeIdOf(updated);
    }

    this.logger.debug(safeMsg`Successfully updated record set group ${logicalId}`);
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    if (progress.sent) {
      if (isUnambiguousClientRefusal(error)) {
        progress.clientRefused = true;
      } else {
        getPriorAttempts(logicalId)?.notePossiblyLanded();
      }
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update record set group ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }

  await waitForRoute53ChangeInsync(
    this.getClient(),
    changeId,
    `record set group ${logicalId}`,
    createMaskedLogSinks(this.logger, context?.maskSecrets)
  );
  return { physicalId: compositeId, wasReplaced: false, attributes: {} };
}

async function ownEarlierWriteMayHold(
  logicalId: string,
  key: string,
  desired: ResourceRecordSet,
  provider: Route53Provider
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
  return bags.some((bag) => {
    const parsed = groupRecordSets(bag);
    if ('refusal' in parsed) return false;
    return parsed.records.some(
      (r) =>
        recordSetKey(r) === key &&
        sameRecordSet(provider.buildResourceRecordSet(recordBag(r)), desired)
    );
  });
}

export async function deleteRecordSetGroup(
  this: Route53Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  this.logger.debug(safeMsg`Deleting Route 53 record set group ${logicalId}: ${physicalId}`);

  if (!properties) {
    throw groupRefusalError(
      `Properties required to delete record set group ${logicalId}`,
      logicalId,
      physicalId
    );
  }
  const parsed = groupRecordSets(properties);
  if ('refusal' in parsed) {
    throw groupRefusalError(
      `Record set group ${logicalId}: the recorded ${parsed.refusal}, so cdkd cannot tell ` +
        `which records to delete`,
      logicalId,
      physicalId
    );
  }
  const records = parsed.records;
  for (const [index, record] of records.entries()) {
    if (recordSetKey(record) !== undefined) continue;
    const redactedSkip = redactedDeleteAddressSkip(
      this.logger,
      logicalId,
      'Route 53 record set group',
      redactedDeleteAddressFields(
        Object.fromEntries(RECORD_IDENTITY_FIELDS.map((f) => [f, record[f]]))
      ),
      context
    );
    if (redactedSkip) return redactedSkip;
    throw groupRefusalError(
      `Record set group ${logicalId}: recorded RecordSets[${index}] has no readable Name / ` +
        `Type / SetIdentifier, so cdkd cannot tell which live record to delete`,
      logicalId,
      physicalId
    );
  }

  const zoneProps = groupZoneProperties(properties, records);
  if ('refusal' in zoneProps) {
    throw groupRefusalError(
      `Record set group ${logicalId}: ${zoneProps.refusal}`,
      logicalId,
      physicalId
    );
  }

  const alreadyGone = async (): Promise<void> => {
    const clientRegion = await this.getClient().config.region();
    assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
  };

  let hostedZoneId: string;
  const composite = parseRecordSetGroupCompositeId(physicalId, logicalId);
  if (composite) {
    hostedZoneId = composite.hostedZoneId;
  } else {
    const redactedZoneSkip = redactedDeleteAddressSkip(
      this.logger,
      logicalId,
      'Route 53 record set group',
      redactedDeleteAddressFields({
        HostedZoneId: zoneProps.zone['HostedZoneId'],
        HostedZoneName: zoneProps.zone['HostedZoneName'],
      }),
      context
    );
    if (redactedZoneSkip) return redactedZoneSkip;
    try {
      hostedZoneId = await existingGroupZone.call(
        this,
        physicalId,
        zoneProps.zone,
        logicalId,
        resourceType
      );
    } catch (error) {
      if (error instanceof HostedZoneNameNotFoundError) {
        await alreadyGone();
        this.logger.warn(
          safeMsg`Hosted zone "${String(zoneProps.zone['HostedZoneName'])}" for record set group ${logicalId} (${physicalId}) no longer exists; treating its records as already deleted and dropping the group from state.`
        );
        return;
      }
      throw error;
    }
  }

  if (records.length === 0) return;

  const changeIds: Array<string | undefined> = [];
  try {
    const deletes: Array<{ record: Record<string, unknown>; set: ResourceRecordSet }> = [];
    for (const record of records) {
      if (
        await settleHeldRecordSet(this, {
          logicalId,
          physicalId,
          resourceType,
          hostedZoneId,
          record,
          context,
        })
      ) {
        continue;
      }
      const bag = recordBag(record);
      const live = await this.findLiveRecordSet(hostedZoneId, bag);
      if (!live) {
        const redactedSkip = redactedDeleteAddressSkip(
          this.logger,
          logicalId,
          'Route 53 record set group',
          redactedDeleteAddressFields(
            Object.fromEntries(RECORD_VALUE_FIELDS.map((f) => [f, record[f]]))
          ),
          context
        );
        if (redactedSkip) return redactedSkip;
      }
      deletes.push({ record, set: live ?? this.buildResourceRecordSet(bag) });
    }

    if (deletes.length === 0) return;

    const send = (sets: ResourceRecordSet[]) =>
      this.getClient().send(
        new ChangeResourceRecordSetsCommand({
          HostedZoneId: hostedZoneId,
          ChangeBatch: {
            Changes: sets.map((set): Change => ({ Action: 'DELETE', ResourceRecordSet: set })),
          },
        })
      );
    const sendSettled = async (sets: ResourceRecordSet[]) => {
      try {
        changeIds.push(changeIdOf(await send(sets)));
      } catch (error) {
        // Route 53 refuses mutations during an AcceleratedRecovery transition; wait, retry once,
        // and never change the zone setting here.
        if (!isZoneDisabledForMutationError(error)) throw error;
        this.logger.info(
          safeMsg`Hosted zone ${hostedZoneId} is mid AcceleratedRecovery transition (marked disabled for mutation); waiting for it to settle before retrying delete of record set group ${logicalId}`
        );
        try {
          await this.waitForAcceleratedRecoveryMutable(hostedZoneId, logicalId, resourceType);
        } catch (waitError) {
          if (isResourceDeadlineStop(waitError)) throwIfDeadlineExpired(error);
          throw waitError;
        }
        throwIfDeadlineExpired(error);
        changeIds.push(changeIdOf(await send(sets)));
      }
    };

    try {
      await sendSettled(deletes.map((d) => d.set));
    } catch (error) {
      if (!isRecordNotFoundRefusal(error)) throw error;
      this.logger.debug(
        safeMsg`Record set group ${logicalId}: the batch delete named a record that is gone; deleting record by record`
      );
      for (const { set } of deletes) {
        try {
          throwIfDeadlineExpired();
          await sendSettled([set]);
        } catch (perRecordError) {
          if (!isRecordNotFoundRefusal(perRecordError)) throw perRecordError;
          await alreadyGone();
        }
      }
    }
    this.logger.debug(safeMsg`Successfully deleted record set group ${logicalId}`);
  } catch (error) {
    if (error instanceof Error && error.name === 'NoSuchHostedZone') {
      await alreadyGone();
      this.logger.debug(
        safeMsg`Hosted zone for record set group ${physicalId} does not exist, skipping deletion`
      );
      return;
    }
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapDeleteError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete record set group ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }

  const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
  for (const changeId of changeIds) {
    await waitForRoute53ChangeInsync(
      this.getClient(),
      changeId,
      `record set group ${logicalId} deletion`,
      log
    );
  }
}

/** Same registry key as in route53/resolve.ts. */
const HOSTED_ZONE_LOOKUP_FAILED = Symbol.for('cdkd.route53.hostedZoneLookupFailed');

function isHostedZoneLookupFailure(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as Record<symbol, unknown>)[HOSTED_ZONE_LOOKUP_FAILED] === true
  );
}

export async function readRecordSetGroup(
  this: Route53Provider,
  physicalId: string,
  logicalId: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const parsed = groupRecordSets(properties);
  if ('refusal' in parsed) return undefined;
  const zoneProps = groupZoneProperties(properties ?? {}, parsed.records);
  if ('refusal' in zoneProps) return undefined;
  let hostedZoneId: string;
  try {
    hostedZoneId = await existingGroupZone.call(
      this,
      physicalId,
      zoneProps.zone,
      logicalId,
      RECORD_SET_GROUP_TYPE
    );
  } catch (err) {
    if (!(err instanceof ProvisioningError) || isHostedZoneLookupFailure(err)) {
      throw err;
    }
    return undefined;
  }

  const observed: Record<string, unknown>[] = [];
  for (const record of parsed.records) {
    const name = record['Name'];
    const type = record['Type'];
    if (typeof name !== 'string' || typeof type !== 'string') return undefined;
    const live = await this.readRecordSetAt({ hostedZoneId, name, type }, recordBag(record));
    if (live === undefined) return undefined;
    // Leave out a member proven gone, so drift reports it and `--revert` re-creates it; only a
    // group with no member left is gone.
    if (live === RESOURCE_NOT_FOUND) continue;
    const { HostedZoneId: _zoneId, ...rest } = live;
    observed.push({
      ...rest,
      ...(record['HostedZoneId'] !== undefined ? { HostedZoneId: record['HostedZoneId'] } : {}),
      ...(record['HostedZoneName'] !== undefined
        ? { HostedZoneName: record['HostedZoneName'] }
        : {}),
    });
  }
  if (observed.length === 0 && parsed.records.length > 0) return RESOURCE_NOT_FOUND;
  // Echo the declared zone key: `drift --revert` uses this read as its desired bag and needs a
  // zone.
  const groupZone: Record<string, unknown> = {};
  for (const key of ['HostedZoneId', 'HostedZoneName'] as const) {
    if (properties?.[key] !== undefined) groupZone[key] = properties[key];
  }
  return { ...groupZone, RecordSets: observed };
}
