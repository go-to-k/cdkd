import type { Route53Provider } from '../route53-provider.js';
import {
  ChangeResourceRecordSetsCommand,
  ListResourceRecordSetsCommand,
  type Change,
  type ResourceRecordSet,
  type RRType,
} from '@aws-sdk/client-route-53';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNameCollision } from '../../../deployment/retryable-errors.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { canonicalizeRoute53QueryName as canonicalizeQueryName } from '../../composite-id.js';
import type {
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceUpdateResult,
  UpdateContext,
} from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  isRedactedRecordedValue,
  redactedDeleteAddressFields,
  redactedDeleteAddressSkip,
} from '../../redacted-delete-address.js';
import {
  isZoneDisabledForMutationError,
  HostedZoneNameNotFoundError,
  parseRecordSetCompositeId,
  recordSetCompositeId,
  normalizeRecordName,
  isCnameConflictRefusal,
  CNAME_CONFLICT_COLLISION_NOTE,
  recordIdentityChanged,
  bareHostedZoneId,
  zoneReferenceChanged,
  recordedZoneForSwitch,
  refuseCfnUnresolvableZoneName,
  withTemplateAliasConflicts,
  revertedRecordMode,
} from './shared.js';
import {
  isRecordValuesMismatchRefusal,
  provesNothingApplied,
  recordSetKey,
  updateBatchClient,
} from './record-set-group-shape.js';
import {
  getPriorAttempts,
  markRefusedBeforeApplying,
} from '../../../deployment/prior-attempt-scope.js';
import {
  isResourceDeadlineStop,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { createMaskedLogSinks } from '../../masked-retry-logger.js';
import { markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { changeIdOf, waitForRoute53ChangeInsync } from './change-wait.js';
import { recordSetCreatePreflight } from './create-preflight.js';
import {
  heldRecordSet,
  keptHolder,
  newNameAction,
  settleHeldRecordSet,
  takesBackRecordSet,
} from './record-holder.js';

export async function createRecordSet(
  this: Route53Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  mask: ((text: string) => string) | undefined,
  replayingState = false
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating Route 53 record set ${logicalId}`);

  recordSetCreatePreflight.call(this, logicalId, resourceType, properties, replayingState);
  // A split-horizon name is refused even on replay: a wrong guess leaves a live record no state
  // tracks.
  const hostedZoneId = await this.resolveHostedZoneId(
    properties,
    logicalId,
    resourceType,
    undefined,
    { requireUnambiguousZoneName: true }
  );

  const recordName = properties['Name'] as string;
  const recordType = properties['Type'] as string;

  // Not `packCompositeId`: it refuses a record name carrying `|`, which Route 53 allows.
  const compositeId = recordSetCompositeId(hostedZoneId, recordName, recordType);

  let changeId: string | undefined;
  try {
    const resourceRecordSet = replayingState
      ? this.buildResourceRecordSet(properties)
      : withTemplateAliasConflicts(this.buildResourceRecordSet(properties), properties);

    const comment = properties['Comment'] as string | undefined;
    const takenOver =
      replayingState &&
      (await takesBackRecordSet(this, logicalId, resourceType, hostedZoneId, properties));

    const created = await this.getClient().send(
      new ChangeResourceRecordSetsCommand({
        HostedZoneId: hostedZoneId,
        ChangeBatch: {
          ...(comment ? { Comment: comment } : {}),
          Changes: [
            {
              Action: takenOver ? 'UPSERT' : 'CREATE',
              ResourceRecordSet: resourceRecordSet,
            },
          ],
        },
      })
    );
    changeId = changeIdOf(created);

    this.logger.debug(`Successfully created record set ${logicalId}: ${compositeId}`);
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    const cnameConflict = isCnameConflictRefusal(error);
    const wrapped = this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create record set ${logicalId}` +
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
      `record set ${logicalId}`,
      createMaskedLogSinks(this.logger, mask)
    );
  } catch (error) {
    throw markCreatedBeforeFailure(error, logicalId, resourceType, compositeId);
  }

  return {
    physicalId: compositeId,
    attributes: {},
  };
}

/** Marks a failure that came before anything was sent, unless an earlier attempt may have landed. */
function beforeAnyWrite(logicalId: string, error: unknown): unknown {
  return error instanceof Error && getPriorAttempts(logicalId)?.possiblyLanded() !== true
    ? markRefusedBeforeApplying(error)
    : error;
}

export async function updateRecordSet(
  this: Route53Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating Route 53 record set ${logicalId}: ${physicalId}`);

  const stateBorne = context?.replayingState === true || context?.desiredFromAwsReadback === true;
  refuseCfnUnresolvableZoneName(
    this,
    properties['HostedZoneName'],
    'Record set',
    logicalId,
    resourceType,
    physicalId,
    stateBorne
  );
  // A state-borne update writes to the id's zone: re-resolving a name could only refuse or guess.
  const recordedComposite = parseRecordSetCompositeId(physicalId);
  const hostedZoneId =
    stateBorne &&
    recordedComposite &&
    !zoneReferenceChanged(previousProperties, properties) &&
    this.compositeAgreesWithTemplate(recordedComposite, previousProperties)
      ? recordedComposite.hostedZoneId
      : await this.resolveHostedZoneId(properties, logicalId, resourceType, physicalId, {
          requireUnambiguousZoneName: true,
        }).catch((error: unknown) => {
          throw beforeAnyWrite(logicalId, error);
        });

  // Switching HostedZoneName/HostedZoneId is not a replacement; another zone here would leave the
  // old record live and untracked.
  if (zoneReferenceChanged(previousProperties, properties)) {
    const parsed = parseRecordSetCompositeId(physicalId);
    const recordedZone =
      parsed && this.compositeAgreesWithTemplate(parsed, previousProperties)
        ? parsed.hostedZoneId
        : await recordedZoneForSwitch(
            this,
            previousProperties,
            logicalId,
            resourceType,
            physicalId,
            'Record set'
          ).catch((error: unknown) => {
            throw beforeAnyWrite(logicalId, error);
          });
    if (bareHostedZoneId(recordedZone) !== bareHostedZoneId(hostedZoneId)) {
      const refusal = new ProvisioningError(
        `Record set ${logicalId}: the template's hosted zone (${hostedZoneId}) is not the one ` +
          `the record is in (${recordedZone}). Moving a record to another zone replaces it: ` +
          `name the new zone with the key the record already uses (HostedZoneId or ` +
          `HostedZoneName) so cdkd plans the replacement.`,
        resourceType,
        logicalId,
        physicalId
      );
      throw beforeAnyWrite(logicalId, refusal);
    }
  }

  const recordName = properties['Name'] as string;
  const recordType = properties['Type'] as string;

  const compositeId = recordSetCompositeId(hostedZoneId, recordName, recordType);

  // A name/type/SetIdentifier change is a new record: DELETE+CREATE in one atomic batch
  // (create-first can conflict). Never on `drift --revert`.
  const identityChanged =
    context?.desiredFromAwsReadback !== true &&
    recordIdentityChanged(previousProperties, properties);
  // An export can read only the name; a Type or SetIdentifier change keeps it.
  const renamed =
    identityChanged &&
    normalizeRecordName(String(previousProperties['Name'])) !== normalizeRecordName(recordName);
  // CloudFormation replaces a renamed record and, under Retain, keeps the old one; the two names
  // never collide.
  const keepOld = renamed && context?.retainOldOnReplace === true;
  try {
    if (renamed) await context?.beforeReplace?.(keepOld ? 'create-first' : 'delete-first');
  } catch (error) {
    throw beforeAnyWrite(logicalId, error);
  }

  const rename = { sent: false, applied: false };
  try {
    const resourceRecordSet = stateBorne
      ? this.buildResourceRecordSet(
          context?.desiredFromAwsReadback === true
            ? revertedRecordMode(properties, previousProperties)
            : properties
        )
      : withTemplateAliasConflicts(this.buildResourceRecordSet(properties), properties);

    const comment = properties['Comment'] as string | undefined;

    // DELETE must carry the live record verbatim. With no live old record, the UPSERT alone is
    // idempotent.
    const heldOld = identityChanged
      ? await heldRecordSet(this, logicalId, resourceType, hostedZoneId, previousProperties)
      : undefined;
    const liveOldRecord =
      identityChanged && !heldOld
        ? await this.findLiveRecordSet(hostedZoneId, previousProperties)
        : undefined;
    if (identityChanged && !heldOld && !liveOldRecord) {
      this.logger.debug(
        safeMsg`Record set ${logicalId}: the previous record is not live in ${hostedZoneId}; writing the renamed record only`
      );
    }
    // A rollback revert of a Retain rename whose own name is live, kept by Retain: a CREATE would
    // collide, and the renamed record may be another owner's, so nothing is sent.
    if (
      keepOld &&
      context?.replayingState === true &&
      (await this.findLiveRecordSet(hostedZoneId, properties)) !== undefined
    ) {
      const mask = context.maskSecrets ?? ((text: string) => text);
      this.logger.warn(
        mask(
          safeMsg`Record set ${logicalId}: ${recordName} is live, kept by UpdateReplacePolicy: Retain, so the rollback sent no change.` +
            (liveOldRecord
              ? safeMsg` ${String(previousProperties['Name'])} is left as it is, tracked by no record: delete it yourself if this deploy created it.`
              : '')
        )
      );
      return { physicalId, wasReplaced: false, sentNothing: true, attributes: {} };
    }
    const keeper =
      context?.replayingState === true && !identityChanged
        ? await keptHolder(this, logicalId, resourceType, hostedZoneId, properties)
        : undefined;
    if (keeper !== undefined) {
      this.logger.warn(
        safeMsg`Record set ${logicalId}: ${keeper} names the same record set and this rollback keeps it, so the record was left as it is.`
      );
      return { physicalId, wasReplaced: false, sentNothing: true, attributes: {} };
    }
    // Under Retain a CREATE, never an UPSERT: the new name may be a record Retain kept earlier.
    const action = identityChanged
      ? await newNameAction(this, properties, resourceRecordSet, {
          logicalId,
          resourceType,
          hostedZoneId,
          replaying: context?.replayingState === true,
          oldName: heldOld ? 'held' : liveOldRecord || keepOld ? 'live' : 'gone',
        })
      : 'UPSERT';
    const changes: Change[] = [
      ...(keepOld || !liveOldRecord
        ? []
        : [{ Action: 'DELETE' as const, ResourceRecordSet: liveOldRecord }]),
      ...(keepOld || !heldOld?.putBack ? [] : [heldOld.putBack]),
      { Action: action, ResourceRecordSet: resourceRecordSet },
    ];

    rename.sent = true;
    const client = identityChanged ? updateBatchClient(this) : this.getClient();
    const updated = await client.send(
      new ChangeResourceRecordSetsCommand({
        HostedZoneId: hostedZoneId,
        ChangeBatch: {
          ...(comment ? { Comment: comment } : {}),
          Changes: changes,
        },
      })
    );
    rename.applied = true;

    try {
      await waitForRoute53ChangeInsync(
        this.getClient(),
        changeIdOf(updated),
        `record set ${logicalId}`,
        createMaskedLogSinks(this.logger, context?.maskSecrets)
      );
    } catch (error) {
      // Under Retain the CREATE made the new record, which no record tracks yet.
      throw keepOld ? markCreatedBeforeFailure(error, logicalId, resourceType, compositeId) : error;
    }

    this.logger.debug(`Successfully updated record set ${logicalId}`);

    return {
      // A revert keeps the recorded id: a scalar (record-name) id would otherwise read as a
      // replacement.
      physicalId: context?.desiredFromAwsReadback === true ? physicalId : compositeId,
      // A SetIdentifier-only rename is a replacement although the composite id is unchanged.
      wasReplaced: identityChanged,
      ...(keepOld && !liveOldRecord && { nothingRetained: true as const }),
      attributes: {},
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    // A journaled failed bag is evidence this resource may have written the new name, so a rename
    // that applied nothing must not become it.
    const attempts = getPriorAttempts(logicalId);
    const mayHaveLanded = rename.applied || (rename.sent && !provesNothingApplied(error));
    if (mayHaveLanded) attempts?.notePossiblyLanded();
    const nothingApplied = identityChanged && !mayHaveLanded && attempts?.possiblyLanded() !== true;
    throw this.wrapCaughtError(context?.maskSecrets, error, (text) => {
      const failure = new ProvisioningError(
        `Failed to update record set ${logicalId}: ${text}`,
        resourceType,
        logicalId,
        physicalId,
        cause
      );
      return nothingApplied ? markRefusedBeforeApplying(failure) : failure;
    });
  }
}

export async function findLiveRecordSet(
  this: Route53Provider,
  hostedZoneId: string,
  properties: Record<string, unknown>
): Promise<ResourceRecordSet | undefined> {
  const name = properties['Name'] as string;
  const type = properties['Type'] as string;
  const setIdentifier =
    typeof properties['SetIdentifier'] === 'string' ? properties['SetIdentifier'] : undefined;
  const resp = await this.getClient().send(
    new ListResourceRecordSetsCommand({
      HostedZoneId: hostedZoneId,
      StartRecordName: canonicalizeQueryName(name),
      StartRecordType: type as RRType,
      ...(setIdentifier !== undefined && { StartRecordIdentifier: setIdentifier }),
      MaxItems: 5,
    })
  );
  const wantedName = normalizeRecordName(name);
  return resp.ResourceRecordSets?.find(
    (r) =>
      r.Name !== undefined &&
      normalizeRecordName(r.Name) === wantedName &&
      r.Type === type &&
      r.SetIdentifier === setIdentifier
  );
}

export async function deleteRecordSet(
  this: Route53Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  this.logger.debug(`Deleting Route 53 record set ${logicalId}: ${physicalId}`);

  if (!properties) {
    throw new ProvisioningError(
      `Properties required to delete record set ${logicalId}`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  // A non-composite id is CloudFormation's record name, which can contain `|`; an unchecked parse
  // hits a bogus zone and reports the delete done.
  const parsedComposite = parseRecordSetCompositeId(physicalId);
  const composite =
    parsedComposite && this.compositeAgreesWithTemplate(parsedComposite, properties)
      ? parsedComposite
      : undefined;
  const redactedSkip = () =>
    redactedDeleteAddressSkip(
      this.logger,
      logicalId,
      'Route 53 record set',
      redactedDeleteAddressFields({
        Name: properties['Name'],
        Type: properties['Type'],
        TTL: properties['TTL'],
        ResourceRecords: properties['ResourceRecords'],
        AliasTarget: properties['AliasTarget'],
        SetIdentifier: properties['SetIdentifier'],
        Weight: properties['Weight'],
        Region: properties['Region'],
        Failover: properties['Failover'],
        MultiValueAnswer: properties['MultiValueAnswer'],
        HealthCheckId: properties['HealthCheckId'],
        GeoLocation: properties['GeoLocation'],
        GeoProximityLocation: properties['GeoProximityLocation'],
        CidrRoutingConfig: properties['CidrRoutingConfig'],
        AZAffinity: properties['AZAffinity'],
      }),
      context
    );
  // A masked value does not hide who else names the record, so that is asked first.
  const declaredZone = properties['HostedZoneId'];
  const zoneKnown =
    composite !== undefined ||
    (typeof declaredZone === 'string' &&
      declaredZone !== '' &&
      !isRedactedRecordedValue(declaredZone));
  const addressable = zoneKnown && recordSetKey(properties) !== undefined;
  if (!addressable) {
    const skipped = redactedSkip();
    if (skipped) return skipped;
  }
  let hostedZoneId: string;
  if (composite) {
    hostedZoneId = composite.hostedZoneId;
  } else {
    const redactedZoneSkip = redactedDeleteAddressSkip(
      this.logger,
      logicalId,
      'Route 53 record set',
      redactedDeleteAddressFields({
        HostedZoneId: properties['HostedZoneId'],
        HostedZoneName: properties['HostedZoneName'],
      }),
      context
    );
    if (redactedZoneSkip) return redactedZoneSkip;
    try {
      hostedZoneId = await this.resolveHostedZoneId(
        properties,
        logicalId,
        resourceType,
        physicalId,
        {
          requireUnambiguousZoneName: true,
        }
      );
    } catch (error) {
      if (error instanceof HostedZoneNameNotFoundError) {
        const clientRegion = await this.getClient().config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.warn(
          `Hosted zone "${String(properties?.['HostedZoneName'])}" for record set ${logicalId} ` +
            `(${physicalId}) no longer exists; treating the record as already deleted and ` +
            `dropping it from state.`
        );
        return;
      }
      throw error;
    }
  }

  let changeId: string | undefined;
  try {
    if (
      await settleHeldRecordSet(this, {
        logicalId,
        physicalId,
        resourceType,
        hostedZoneId,
        record: properties,
        context,
      })
    ) {
      return;
    }
    const skipped = redactedSkip();
    if (skipped) return skipped;
    const resourceRecordSet = this.buildResourceRecordSet(properties);

    const sendDelete = (recordSet: ResourceRecordSet) =>
      this.getClient().send(
        new ChangeResourceRecordSetsCommand({
          HostedZoneId: hostedZoneId,
          ChangeBatch: {
            Changes: [
              {
                Action: 'DELETE',
                ResourceRecordSet: recordSet,
              },
            ],
          },
        })
      );
    const deleteRecord = async (recordSet: ResourceRecordSet): Promise<void> => {
      try {
        changeId = changeIdOf(await sendDelete(recordSet));
      } catch (error) {
        // Route 53 refuses all mutations during an AcceleratedRecovery transition; wait, retry
        // once, and never change the zone setting from a record delete.
        if (!isZoneDisabledForMutationError(error)) throw error;
        this.logger.info(
          `Hosted zone ${hostedZoneId} is mid AcceleratedRecovery transition (marked disabled for mutation); waiting for it to settle before retrying delete of record set ${logicalId}`
        );
        try {
          await this.waitForAcceleratedRecoveryMutable(hostedZoneId, logicalId, resourceType);
        } catch (waitError) {
          if (isResourceDeadlineStop(waitError)) throwIfDeadlineExpired(error);
          throw waitError;
        }
        // go-to-k/cdkd#8837: no resend past --resource-timeout; the refusal waited out is reported.
        throwIfDeadlineExpired(error);
        changeId = changeIdOf(await sendDelete(recordSet));
      }
    };

    try {
      await deleteRecord(resourceRecordSet);
    } catch (error) {
      // Recorded values can lag the live record, so retry with the live one; if none is found,
      // rethrow since the lookup cannot prove it gone.
      if (!isRecordValuesMismatchRefusal(error)) throw error;
      const live = await this.findLiveRecordSet(hostedZoneId, properties);
      if (!live) throw error;
      // go-to-k/cdkd#8837: the read may have crossed --resource-timeout.
      throwIfDeadlineExpired(error);
      this.logger.debug(
        safeMsg`Record set ${logicalId}: the recorded values differ from the live record; deleting the live record`
      );
      await deleteRecord(live);
    }

    this.logger.debug(`Successfully deleted record set ${logicalId}`);
  } catch (error) {
    // Match the message, not `InvalidChangeBatch`: that name also covers protected records that
    // still exist.
    if (error instanceof Error && error.message.includes('it was not found')) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`Record set ${physicalId} does not exist, skipping deletion`);
      return;
    }
    if (error instanceof Error && error.name === 'NoSuchHostedZone') {
      this.logger.debug(
        `Hosted zone for record set ${physicalId} does not exist, skipping deletion`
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
          `Failed to delete record set ${logicalId}: ${text}`,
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
    `record set ${logicalId} deletion`,
    createMaskedLogSinks(this.logger, context?.maskSecrets)
  );
}

export function buildResourceRecordSet(
  this: Route53Provider,
  properties: Record<string, unknown>
): ResourceRecordSet {
  const name = properties['Name'] as string;
  const type = properties['Type'] as string;
  const ttl = properties['TTL'] as string | number | undefined;
  const resourceRecords = properties['ResourceRecords'] as unknown[] | undefined;
  const aliasTarget = properties['AliasTarget'] as Record<string, unknown> | undefined;

  const recordSet: ResourceRecordSet = {
    Name: name,
    Type: type as RRType,
  };

  if (aliasTarget) {
    recordSet.AliasTarget = {
      HostedZoneId: aliasTarget['HostedZoneId'] as string,
      DNSName: aliasTarget['DNSName'] as string,
      EvaluateTargetHealth: (aliasTarget['EvaluateTargetHealth'] as boolean) ?? false,
    };
  } else {
    if (ttl !== undefined) {
      recordSet.TTL = Number(ttl);
    }

    if (resourceRecords) {
      recordSet.ResourceRecords = resourceRecords.map((record) => {
        if (typeof record === 'string') {
          return { Value: record };
        }
        return record as { Value: string };
      });
    }
  }

  // `!== undefined`, not truthiness: falsy values such as Weight=0 must be sent.
  const setIdentifier = properties['SetIdentifier'] as string | undefined;
  if (setIdentifier !== undefined) {
    recordSet.SetIdentifier = setIdentifier;
  }

  const weight = properties['Weight'] as number | string | undefined;
  if (weight !== undefined) {
    recordSet.Weight = Number(weight);
  }

  const region = properties['Region'] as string | undefined;
  if (region !== undefined) {
    recordSet.Region = region as ResourceRecordSet['Region'];
  }

  const failover = properties['Failover'] as string | undefined;
  if (failover !== undefined) {
    recordSet.Failover = failover as ResourceRecordSet['Failover'];
  }

  const multiValueAnswer = properties['MultiValueAnswer'] as boolean | string | undefined;
  if (multiValueAnswer !== undefined) {
    recordSet.MultiValueAnswer =
      typeof multiValueAnswer === 'string'
        ? multiValueAnswer.toLowerCase() === 'true'
        : multiValueAnswer;
  }

  const healthCheckId = properties['HealthCheckId'] as string | undefined;
  if (healthCheckId !== undefined) {
    recordSet.HealthCheckId = healthCheckId;
  }

  const geoLocation = properties['GeoLocation'] as Record<string, unknown> | undefined;
  if (geoLocation) {
    recordSet.GeoLocation = {
      ...(geoLocation['ContinentCode'] !== undefined
        ? { ContinentCode: geoLocation['ContinentCode'] as string }
        : {}),
      ...(geoLocation['CountryCode'] !== undefined
        ? { CountryCode: geoLocation['CountryCode'] as string }
        : {}),
      ...(geoLocation['SubdivisionCode'] !== undefined
        ? { SubdivisionCode: geoLocation['SubdivisionCode'] as string }
        : {}),
    };
  }

  const geoProximityLocation = properties['GeoProximityLocation'] as
    | Record<string, unknown>
    | undefined;
  if (geoProximityLocation) {
    const gpl: ResourceRecordSet['GeoProximityLocation'] = {};
    if (geoProximityLocation['AWSRegion'] !== undefined) {
      gpl.AWSRegion = geoProximityLocation['AWSRegion'] as string;
    }
    if (geoProximityLocation['LocalZoneGroup'] !== undefined) {
      gpl.LocalZoneGroup = geoProximityLocation['LocalZoneGroup'] as string;
    }
    const coordinates = geoProximityLocation['Coordinates'] as Record<string, unknown> | undefined;
    if (coordinates) {
      gpl.Coordinates = {
        Latitude: coordinates['Latitude'] as string,
        Longitude: coordinates['Longitude'] as string,
      };
    }
    if (geoProximityLocation['Bias'] !== undefined) {
      gpl.Bias = Number(geoProximityLocation['Bias']);
    }
    recordSet.GeoProximityLocation = gpl;
  }

  const cidrRoutingConfig = properties['CidrRoutingConfig'] as Record<string, unknown> | undefined;
  if (cidrRoutingConfig) {
    const crc: ResourceRecordSet['CidrRoutingConfig'] = {} as NonNullable<
      ResourceRecordSet['CidrRoutingConfig']
    >;
    if (cidrRoutingConfig['CollectionId'] !== undefined) {
      crc.CollectionId = cidrRoutingConfig['CollectionId'] as string;
    }
    if (cidrRoutingConfig['LocationName'] !== undefined) {
      crc.LocationName = cidrRoutingConfig['LocationName'] as string;
    }
    recordSet.CidrRoutingConfig = crc;
  }

  const azAffinity = properties['AZAffinity'] as Record<string, unknown> | undefined;
  if (azAffinity) {
    const aza: NonNullable<ResourceRecordSet['AZAffinity']> = {};
    if (azAffinity['LocationType'] !== undefined) {
      aza.LocationType = azAffinity['LocationType'] as NonNullable<
        ResourceRecordSet['AZAffinity']
      >['LocationType'];
    }
    if (azAffinity['LocationId'] !== undefined) {
      aza.LocationId = azAffinity['LocationId'] as string;
    }
    recordSet.AZAffinity = aza;
  }

  return recordSet;
}
