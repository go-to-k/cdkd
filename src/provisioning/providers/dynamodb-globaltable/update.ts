import { isInterruptedWaitError } from '../../interrupt-watch.js';
import { sendAfterTableTags } from '../../dynamodb-tag-conflict.js';
import {
  DescribeTableCommand,
  DynamoDBClient,
  TagResourceCommand,
  UntagResourceCommand,
  type AttributeDefinition,
} from '@aws-sdk/client-dynamodb';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';

import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import {
  clearTagWrites,
  isDynamoDBTableArnIn,
  recordTagWrite,
} from '../../tags-own-write-baseline.js';
import { compareTagLists, planTagDiff, tagPlanWarning } from '../../tag-list.js';
import {
  coerceCfnBoolean,
  configBooleanRefusal,
  configStringRefusal,
  requireConfigString,
} from '../../config-shape.js';

import { guardIndexReplacements } from '../../dynamodb-index-names.js';
import { vectorIndexesShapeDetail } from '../../dynamodb-vector-indexes.js';
import { protectedReplacementAdvice } from '../../replacement-protection-advice.js';
import { deployReplaceCommand } from '../../../utils/pasteable-command.js';
import { unchangedBehindSecretReference } from '../../secret-reference-immutable.js';
import {
  immutablePropertyChange,
  warnImmutablesKeptOnRevert,
  type ImmutableProperty,
} from '../../immutable-property-guard.js';
import type { ResourceUpdateResult, UpdateContext, SecretMasker } from '../../../types/resource.js';
import { keepUnreadReplicaMembers } from '../../dynamodb-replica-settings.js';
import {
  unsettledScope,
  REGION_SEGMENT,
  markAttemptedItems,
  markUnsettled,
  isUnsettled,
} from './projection.js';
import {
  refuseMalformedReplicaTags,
  disassociationProtectionRefusal,
  replicaSettingsRefusal,
  extractLocalDeletionProtection,
  replicaKeyBlocks,
} from './replica-shape.js';
import {
  asRecord,
  autoScalingTargetKey,
  collectAutoScalingTargets,
  collectDesiredKeyAttributeNames,
  declaredCrossRegions,
} from './capacity.js';
import { globalSecondaryIndexesShapeDetail } from './throughput.js';

import {
  deepEqual,
  gsiImmutableChangeNames,
  gsiImmutableMembersChanged,
  lsiListOrEmpty,
} from './gsi-diff.js';
import { canonicalizeStaleIndexList } from '../dynamodb-table/indexes.js';
import { ttlEnableWithoutNameRefusal } from '../../dynamodb-ttl.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import { applyRegionalTarget, retryLeftTargets } from './scaling-leftovers.js';
import {
  joinedItems,
  owedAfterFailure,
  unsettledItemsTopKey,
} from '../../../state/unsettled-properties.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';
import { DEFAULT_BILLING_MODE } from './billing-removal.js';
import {
  deployRegionWrites,
  recreateReplicaCommand,
  settleRegionalTargets,
  withoutReadScalingIn,
  withoutReplicaReads,
} from './scalable-target-regions.js';
import { updatePhasePlan } from './update-plan.js';
import { updatePhaseTable } from './update-table.js';
import { updatePhaseReplicas } from './update-replicas.js';
import { updatePhaseIndexes } from './update-indexes.js';
import { disableRemovedStream } from './stream-removal.js';
import { notePartsPlanned, planningTagsOf } from '../../tag-sends.js';
import { replicaTagHolder } from '../../dynamodb-replica-settings.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';

/**
 * UpdateTable rejects ReplicaUpdates with BillingMode/GSI updates: one call each, ACTIVE between.
 * Only the flip to PROVISIONED adds GSI capacity.
 */
export async function update(
  this: DynamoDBGlobalTableProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  givenContext?: UpdateContext
): Promise<ResourceUpdateResult> {
  // A retry or a rollback of a failed update finds the replica gone, and only this still says why.
  const owed = this.owedByFailedUpdate.get(physicalId);
  this.owedByFailedUpdate.delete(physicalId);
  const context: UpdateContext | undefined = owed
    ? {
        ...givenContext,
        unsettledItems: joinedItems(givenContext?.unsettledItems, owed),
      }
    : givenContext;
  const replicaRegions = new Set<string>([
    ...declaredReplicaRegions(properties),
    ...declaredReplicaRegions(previousProperties),
  ]);
  clearTagWrites('AWS::DynamoDB::GlobalTable', (arn) =>
    isDynamoDBTableArnIn(arn.split('/stream/')[0]!, physicalId, replicaRegions)
  );
  const left = { names: new Set<string>(), items: new Map<string, Set<string>>() };
  // Async-local scope: only sends inside this update mark unsettled keys, and concurrent updates
  // never share one.
  return unsettledScope.run(
    {
      mark: (key) => context?.markUnsettled?.(key),
      unsettled: context?.unsettledProperties ?? new Set(),
      attempted: (path, items) => context?.markAttempted?.(path, items),
      left,
      given: context?.unsettledItems,
    },
    async () => {
      const update = warnImmutablesKeptOnRevert(
        GLOBAL_TABLE_IMMUTABLE_PROPERTIES,
        properties,
        previousProperties,
        context,
        { resourceType, logicalId, logger: this.logger, maskSecrets: context?.maskSecrets },
        () =>
          this.updateInScope(
            logicalId,
            physicalId,
            resourceType,
            properties,
            previousProperties,
            context
          )
      );
      const result = await update.catch((error: unknown) => {
        // The failed record keeps marks only, and a retry's AWS-side baseline shows none of these.
        const stillOwed = owedAfterFailure(context?.unsettledItems, left.items);
        if (stillOwed.size > 0) this.owedByFailedUpdate.set(physicalId, stillOwed);
        for (const [path, items] of stillOwed) {
          context?.markUnsettled?.(unsettledItemsTopKey(path));
          context?.markAttempted?.(path, [...items]);
        }
        throw error;
      });
      if (left.names.size === 0 && left.items.size === 0) return result;
      const names = new Set([...(result.leftUnsettled ?? []), ...left.names]);
      return {
        ...result,
        ...(names.size > 0 && { leftUnsettled: [...names].sort() }),
        ...(left.items.size > 0 && {
          leftUnsettledItems: Object.fromEntries(
            [...left.items].map(([path, items]) => [path, [...items].sort()])
          ),
        }),
      };
    }
  );
}

export interface UpdateInScopeLocals {
  physicalId: string;
  logicalId: string;
  maskSecrets: SecretMasker;
  currentRegion: string;
  properties: Record<string, unknown>;
  previousProperties: Record<string, unknown>;
  context: UpdateContext | undefined;
  warn: (message: string) => void;
  resourceType: string;
  log: MaskedLogSinks;
  effectiveProperties: Record<string, unknown> | undefined;
  debug: (message: string) => void;
  newAttrs: AttributeDefinition[];
}

export const GLOBAL_TABLE_IMMUTABLE_PROPERTIES: readonly ImmutableProperty[] = [
  { key: 'TableName' },
  { key: 'KeySchema', same: (a, b) => deepEqual(a, b) },
];

export async function updateInScope(
  this: DynamoDBGlobalTableProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  notePartsPlanned();
  if (context?.desiredFromAwsReadback === true) {
    properties = keepUnreadReplicaMembers(properties, previousProperties);
  }
  const log = this.operationSinks(context, [
    [properties['TableName'], physicalId],
    [previousProperties['TableName'], physicalId],
  ]);
  const maskSecrets: SecretMasker = log.mask;
  const warn = log.warn;
  const original = properties;
  properties = guardIndexReplacements(
    properties,
    previousProperties,
    context,
    resourceType,
    logicalId,
    physicalId,
    warn
  );
  const debug = log.debug;
  debug(`Updating DynamoDB GlobalTable ${logicalId}: ${log.value(physicalId)}`);
  refuseMalformedReplicaTags(properties, resourceType, logicalId, physicalId);
  const disassociationRefusal = disassociationProtectionRefusal(
    properties,
    previousProperties,
    logicalId
  );
  if (disassociationRefusal !== undefined) {
    if (context?.replayingState !== true && context?.desiredFromAwsReadback !== true) {
      throw new ProvisioningError(
        log.mask(disassociationRefusal),
        resourceType,
        logicalId,
        physicalId
      );
    }
    warn(
      `${disassociationRefusal} Proceeding: this update restores a recorded or read-back configuration.`
    );
  }

  // Resolve the region lazily: config.region() can reject, and an empty method-wide region would
  // let the replica diff Delete the LOCAL replica.
  const replaceRemedy = async (): Promise<string> => {
    const replaceFlags = deployReplaceCommand(true);
    let guardRegion = '';
    try {
      guardRegion = (await this.dynamoDBClient.config.region()) ?? '';
    } catch {
      guardRegion = '';
    }
    const protectedReplica =
      guardRegion === '' || extractLocalDeletionProtection(previousProperties, guardRegion) === true
        ? undefined
        : (Array.isArray(previousProperties['Replicas'])
            ? (previousProperties['Replicas'] as unknown[])
            : []
          )
            .map(asRecord)
            .find(
              (r) =>
                typeof r?.['Region'] === 'string' &&
                r['Region'] !== guardRegion &&
                coerceCfnBoolean(r['DeletionProtectionEnabled']) === true
            )?.['Region'];
    if (typeof protectedReplica === 'string') {
      return protectedReplacementAdvice({
        evidence:
          "cdkd's recorded properties for this table carry " +
          `DeletionProtectionEnabled: true for the ${protectedReplica} replica`,
        replaceFlags,
        disable: {
          before: 'aws dynamodb update-table --table-name',
          identifier: physicalId,
          after: '--no-deletion-protection-enabled',
          caveat: "Run it with --region set to that replica's region.",
          maskSecrets,
        },
      });
    }
    return extractLocalDeletionProtection(previousProperties, guardRegion) === true
      ? protectedReplacementAdvice({
          evidence:
            "cdkd's recorded properties for this table carry " +
            'DeletionProtectionEnabled: true for the deploy region',
          replaceFlags,
          disable: {
            before: 'aws dynamodb update-table --table-name',
            identifier: physicalId,
            after: '--no-deletion-protection-enabled',
            maskSecrets,
          },
        })
      : `replacement required (deploy with ${replaceFlags}, or destroy + redeploy)`;
  };
  const tableNameMove = immutablePropertyChange(
    GLOBAL_TABLE_IMMUTABLE_PROPERTIES[0]!,
    properties,
    previousProperties,
    context
  );
  if (
    tableNameMove !== undefined &&
    (tableNameMove !== 'change' ||
      !(await unchangedBehindSecretReference({
        resourceType,
        key: 'TableName',
        desired: properties['TableName'],
        previous: previousProperties['TableName'],
        physicalName: physicalId,
      })))
  ) {
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      log.mask(`TableName is immutable on AWS::DynamoDB::GlobalTable; ${await replaceRemedy()}`)
    );
  }
  if (
    immutablePropertyChange(
      GLOBAL_TABLE_IMMUTABLE_PROPERTIES[1]!,
      properties,
      previousProperties,
      context
    ) !== undefined
  ) {
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      log.mask(`KeySchema is immutable on AWS::DynamoDB::GlobalTable; ${await replaceRemedy()}`)
    );
  }
  if (
    !deepEqual(
      canonicalizeStaleIndexList(lsiListOrEmpty(properties['LocalSecondaryIndexes'])),
      canonicalizeStaleIndexList(lsiListOrEmpty(previousProperties['LocalSecondaryIndexes']))
    )
  ) {
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      log.mask(
        `LocalSecondaryIndexes is immutable on AWS::DynamoDB::GlobalTable; ${await replaceRemedy()}`
      )
    );
  }
  // Refuse removal only if a desired key still references the attribute; dropping a GSI normally
  // drops its attribute too.
  const oldAttrs = (previousProperties['AttributeDefinitions'] ?? []) as AttributeDefinition[];
  const newAttrs = (properties['AttributeDefinitions'] ?? []) as AttributeDefinition[];
  const desiredKeyAttrNames = collectDesiredKeyAttributeNames(properties);
  const removedAttrs = oldAttrs.filter(
    (o) => !newAttrs.some((n) => n.AttributeName === o.AttributeName)
  );
  const removedButStillReferenced = removedAttrs.filter(
    (a) => a.AttributeName !== undefined && desiredKeyAttrNames.has(a.AttributeName)
  );
  if (removedButStillReferenced.length > 0) {
    // Not ResourceUpdateNotSupportedError: --replace would drop the table, then fail to re-create
    // it from this invalid template.
    throw new ProvisioningError(
      `AttributeDefinitions removals are immutable on AWS::DynamoDB::GlobalTable while a ` +
        `key schema still references them (offenders: ${removedButStillReferenced.map((a) => log.value(a.AttributeName)).join(', ')}); ` +
        `the template is invalid: declare the attribute in AttributeDefinitions or drop it ` +
        `from the key schema (a replacement cannot apply it either)`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  // Refuse changed malformed values before any write; state replay and drift revert only warn,
  // since that bag cannot be edited.
  if (context?.replayingState !== true && context?.desiredFromAwsReadback !== true) {
    const changed = (key: string): boolean => !deepEqual(properties[key], previousProperties[key]);
    const refuse = (refusal: string, cause?: unknown): never => {
      throw new ProvisioningError(
        log.mask(
          `AWS::DynamoDB::GlobalTable ${logicalId}: ${refusal.replace(/\.$/, '')}. Nothing was ` +
            `applied to the table; fix the template value`
        ),
        resourceType,
        logicalId,
        physicalId,
        cause instanceof Error ? cause : undefined
      );
    };
    let refusal: string | undefined;
    if (changed('BillingMode')) {
      try {
        requireConfigString(
          properties['BillingMode'],
          DEFAULT_BILLING_MODE,
          'AWS::DynamoDB::GlobalTable BillingMode'
        );
      } catch (error) {
        refuse(describeAwsFailure(error).detail, error);
      }
    }
    if (
      refusal === undefined &&
      !deepEqual(properties['StreamSpecification'], previousProperties['StreamSpecification'])
    ) {
      refusal = configStringRefusal(
        properties['StreamSpecification'],
        'StreamViewType',
        'NEW_AND_OLD_IMAGES',
        'AWS::DynamoDB::GlobalTable StreamSpecification'
      );
    }
    if (
      refusal === undefined &&
      (changed('SSESpecification') ||
        !deepEqual(replicaKeyBlocks(properties), replicaKeyBlocks(previousProperties)))
    ) {
      refusal = configBooleanRefusal(
        properties['SSESpecification'],
        'SSEEnabled',
        'AWS::DynamoDB::GlobalTable SSESpecification'
      );
    }
    if (refusal === undefined && changed('GlobalSecondaryIndexes')) {
      refusal = globalSecondaryIndexesShapeDetail(
        properties['GlobalSecondaryIndexes'],
        maskSecrets
      );
    }
    if (refusal === undefined && changed('GlobalSecondaryIndexes')) {
      let liveUnreadable = undefined as string | undefined;
      let immutable = gsiImmutableChangeNames(
        previousProperties['GlobalSecondaryIndexes'],
        properties['GlobalSecondaryIndexes']
      );
      // An older record may hold a shape AWS never took, so don't refuse an index that live AWS
      // already holds as declared.
      if (immutable.length > 0) {
        immutable = await gsiImmutableNamesStillPending(
          this.dynamoDBClient,
          physicalId,
          immutable,
          properties['GlobalSecondaryIndexes'],
          (error) => {
            liveUnreadable = describeAwsFailure(error).summary;
            debug(
              `Could not read the live indexes of ${physicalId} before the index-shape ` +
                `refusal (${liveUnreadable}); refusing on the recorded shape`
            );
          }
        );
      }
      if (immutable.length > 0) {
        refusal =
          `GlobalSecondaryIndexes ${immutable.map((n) => maskSecrets(n)).join(', ')}: ` +
          `KeySchema or Projection changed, which DynamoDB cannot modify on an existing ` +
          `index (CloudFormation fails the same update). Rename the index so it is deleted ` +
          `and re-created under the new name, or restore its previous KeySchema and Projection` +
          (liveUnreadable === undefined
            ? ''
            : ` (live indexes unreadable: ${maskSecrets(liveUnreadable)})`);
      }
    }
    if (refusal === undefined && changed('TimeToLiveSpecification')) {
      refusal = ttlEnableWithoutNameRefusal(
        properties['TimeToLiveSpecification'],
        'AWS::DynamoDB::GlobalTable TimeToLiveSpecification'
      );
    }
    if (refusal === undefined && changed('VectorIndexes')) {
      refusal = vectorIndexesShapeDetail(properties['VectorIndexes']);
    }
    if (refusal === undefined) {
      refusal = replicaSettingsRefusal(properties, previousProperties);
    }
    if (refusal !== undefined) refuse(refusal);
  } else {
    const sseEnabledRefusal = configBooleanRefusal(
      properties['SSESpecification'],
      'SSEEnabled',
      'AWS::DynamoDB::GlobalTable SSESpecification'
    );
    if (sseEnabledRefusal !== undefined) {
      warn(`${sseEnabledRefusal}. Encryption is treated as enabled, the block's default.`);
    }
  }

  const currentRegion = (await this.dynamoDBClient.config.region()) ?? '';

  const effectiveProperties = properties === original ? undefined : properties;

  try {
    const p0 = await updatePhasePlan.call(this, {
      physicalId,
      logicalId,
      maskSecrets,
      currentRegion,
      properties,
      previousProperties,
      context,
      warn,
      resourceType,
      log,
      effectiveProperties,
    });
    const p1 = await updatePhaseTable.call(this, {
      context,
      desiredGsiUnusable: p0.desiredGsiUnusable,
      previousProperties,
      currentRegion,
      oldBilling: p0.oldBilling,
      maskSecrets,
      effectiveProperties: p0.effectiveProperties,
      properties,
      billingUnusable: p0.billingUnusable,
      recordedOldBilling: p0.recordedOldBilling,
      newBilling: p0.newBilling,
      keepLiveWriteScaling: p0.keepLiveWriteScaling,
      describeResp: p0.describeResp,
      onDemandCeilingLive: p0.onDemandCeilingLive,
      desiredCeilings: p0.desiredCeilings,
      flatUpdate: p0.flatUpdate,
      flatChanged: p0.flatChanged,
      physicalId,
      logicalId,
      tableClassUpdate: p0.tableClassUpdate,
      tableClassFromTemplate: p0.tableClassFromTemplate,
      sseUpdate: p0.sseUpdate,
      liveHasCrossRegionReplica: p0.liveHasCrossRegionReplica,
      deferredSseUpdate: p0.deferredSseUpdate,
      deferredSseFromTemplate: p0.deferredSseFromTemplate,
      sseFromTemplate: p0.sseFromTemplate,
      keylessSseFromTemplate: p0.keylessSseFromTemplate,
      onUnusableGsiBlock: p0.onUnusableGsiBlock,
      onUnusablePreviousGsiBlock: p0.onUnusablePreviousGsiBlock,
      previousGsiUnusable: p0.previousGsiUnusable,
      resourceType,
      liveWarmByIndexName: p0.liveWarmByIndexName,
      debug,
      literalWriteMoves: p0.literalWriteMoves,
      tableCapacityChange: p0.tableCapacityChange,
      staysReplicated: p0.staysReplicated,
    });
    const switched = p0.oldBilling === 'PAY_PER_REQUEST' && p0.newBilling === 'PROVISIONED';
    const unsettled = (key: string): boolean => context?.unsettledProperties?.has(key) === true;
    const retry = unsettled('BillingMode') || unsettled('GlobalSecondaryIndexes');
    const recorded = { ...previousProperties, ...context?.unsettledRecordedValues };
    if (
      p0.newBilling === 'PROVISIONED' &&
      (switched || retry) &&
      !p0.liveHasCrossRegionReplica &&
      declaredCrossRegions(properties, currentRegion).some(
        (region) => !declaredCrossRegions(previousProperties, currentRegion).includes(region)
      )
    ) {
      // The record's equal bounds hide that an on-demand table holds none, and AWS refuses a first
      // replica without them.
      const live = (p0.describeResp.Table?.GlobalSecondaryIndexes ?? []).flatMap(
        (i) => i.IndexName ?? []
      );
      for (const target of deployRegionWrites(properties, recorded, currentRegion, live)) {
        throwIfDeadlineExpired();
        await applyRegionalTarget(
          this,
          physicalId,
          { ...target, region: currentRegion },
          undefined,
          target.settings,
          undefined,
          maskSecrets
        );
      }
    }
    const { listed, unlisted } = p0;
    for (const region of unlisted) {
      const declared = declaredCrossRegions(properties, currentRegion).includes(region);
      if (declared && p0.newBilling !== 'PROVISIONED' && p0.oldBilling !== 'PROVISIONED') continue;
      warn(
        `AWS lists no replica of ${physicalId} in ${region}, so this update leaves the ` +
          `auto-scaling targets there alone` +
          (declared
            ? `. To make the replica again, run: ${recreateReplicaCommand(maskSecrets, physicalId, currentRegion, region)}`
            : ` and has no replica to delete.`)
      );
    }
    for (const side of [previousProperties, properties]) {
      for (const target of collectAutoScalingTargets(side, currentRegion)) {
        if (unlisted.includes(target.region)) {
          p1.autoScalingApplied.add(autoScalingTargetKey(target));
        }
      }
    }
    const p2 = await updatePhaseReplicas.call(this, {
      ...withoutReadScalingIn(
        unlisted,
        properties,
        switched ? withoutReplicaReads(previousProperties, listed) : previousProperties
      ),
      physicalId,
      logicalId,
      maskSecrets,
      currentRegion,
      autoScalingApplied: p1.autoScalingApplied,
      newBilling: p0.newBilling,
      tableArn: p0.tableArn,
      resourceType,
      oldBilling: p0.oldBilling,
      warn,
      debug,
      describeResp: p0.describeResp,
      context,
      deferredSseUpdate: p1.deferredSseUpdate,
      deferredSseFromTemplate: p1.deferredSseFromTemplate,
      keylessSseFromTemplate: p1.keylessSseFromTemplate,
      unlistedRegions: unlisted,
      liveIndexNames: p0.liveIndexNames,
    });
    const streamDisabled = await disableRemovedStream.call(this, {
      properties,
      previousProperties,
      physicalId,
      logicalId,
      currentRegion,
      live: p0.describeResp.Table,
      maskSecrets,
      debug,
      warn,
    });
    const result = await updatePhaseIndexes.call(this, {
      previousProperties,
      currentRegion,
      oldBilling: p0.oldBilling,
      onUnusablePreviousGsiBlock: p0.onUnusablePreviousGsiBlock,
      maskSecrets,
      previousGsiUnusable: p1.previousGsiUnusable,
      desiredSdkIndexes: p0.desiredSdkIndexes,
      describeResp: p0.describeResp,
      newBilling: p0.newBilling,
      liveBillingMode: p0.liveBillingMode,
      properties,
      liveIndexNames: p0.liveIndexNames,
      unlisted,
      warn,
      logicalId,
      physicalId,
      desiredGsiUnusable: p1.desiredGsiUnusable,
      debug,
      liveWarmByIndexName: p0.liveWarmByIndexName,
      newAttrs,
      gsiHandledByBillingFlip: p1.gsiHandledByBillingFlip,
      vectorIndexPlan: p0.vectorIndexPlan,
      autoScalingApplied: p1.autoScalingApplied,
      staysReplicated: p0.staysReplicated,
      addedReplicaRegions: p2.addedReplicaRegions,
      replicaKeepOnRemoval: p2.replicaKeepOnRemoval,
      context,
      log,
      resourceType,
      effectiveProperties: p1.effectiveProperties,
    });
    const targetMode =
      p0.newBilling === 'PAY_PER_REQUEST'
        ? (p0.oldBilling === 'PROVISIONED' || unsettled('BillingMode')) && 'on-demand'
        : switched || unsettled('BillingMode')
          ? 'switched'
          : // The previous side of a retry reads the deploy region only.
            // A drift revert is not told what a deploy left unsettled.
            unsettled('WriteProvisionedThroughputSettings') ||
              unsettled('GlobalSecondaryIndexes') ||
              context?.desiredFromAwsReadback === true
            ? 'resend'
            : 'changed';
    const replicated =
      p0.liveHasCrossRegionReplica ||
      [...p2.addedReplicaRegions].some((region) => region !== currentRegion);
    const liveRegions = new Set([...listed, ...p2.addedReplicaRegions]);
    const leftUnsettled =
      (replicated || retry) && targetMode
        ? await settleRegionalTargets(this, targetMode, {
            physicalId,
            properties,
            previousProperties,
            recorded,
            retry,
            everReplicated: replicated || declaredCrossRegions(recorded, currentRegion).length > 0,
            currentRegion,
            liveRegions,
            items: context?.unsettledItems,
            maskSecrets,
          })
        : [];
    await retryLeftTargets(this, {
      physicalId,
      items: context?.unsettledItems,
      properties,
      onDemand: p0.newBilling === 'PAY_PER_REQUEST',
      currentRegion,
      liveRegions,
      maskSecrets,
    });
    return {
      ...result,
      ...(streamDisabled && { attributes: { ...result.attributes, StreamArn: undefined } }),
      ...(leftUnsettled.length > 0 && { leftUnsettled }),
    };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update DynamoDB GlobalTable ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function applyTagDiff(
  this: DynamoDBGlobalTableProvider,
  tableArn: string,
  resourceType: string,
  logicalId: string,
  oldTagsRaw: unknown,
  newTagsRaw: unknown,
  maskSecrets: SecretMasker,
  region?: string
): Promise<void> {
  await this.applyTagDiffOnClient(
    this.dynamoDBClient,
    tableArn,
    resourceType,
    logicalId,
    oldTagsRaw,
    newTagsRaw,
    maskSecrets,
    region
  );
}

export async function applyCrossRegionReplicaTagsDiff(
  this: DynamoDBGlobalTableProvider,
  tableArn: string | undefined,
  region: string,
  oldTags: unknown,
  newTags: unknown,
  resourceType: string,
  logicalId: string,
  physicalIdForLogs: string,
  maskSecrets: SecretMasker = (text) => text
): Promise<void> {
  const warn = (message: string): void => this.logger.warn(maskSecrets(message));
  if (deepEqual(oldTags, newTags) && !isUnsettled('Replicas')) return;
  if (!tableArn) {
    warn(
      `Local DescribeTable returned no TableArn — cannot propagate Tags to cross-region replica ${region} of ${physicalIdForLogs}`
    );
    return;
  }
  const replicaArn = this.replicaArnForRegion(tableArn, region);
  if (!replicaArn) {
    warn(
      `Could not derive replica ARN for region ${region} from ${tableArn} — skipping Tags propagation for ${physicalIdForLogs}`
    );
    return;
  }
  try {
    const regionalClient = this.getRegionalClient(region);
    await this.applyTagDiffOnClient(
      regionalClient,
      replicaArn,
      resourceType,
      `${logicalId} (replica ${region})`,
      oldTags,
      newTags,
      maskSecrets,
      region
    );
  } catch (tagErr) {
    if (isInterruptedWaitError(tagErr)) throw tagErr;
    warn(
      `Could not apply Tags diff to cross-region replica ${region} of ${physicalIdForLogs}: ${describeAwsFailure(tagErr).detail}. The replica's Tags state will surface as drift until the next successful deploy.`
    );
  }
}

export async function applyTagDiffOnClient(
  this: DynamoDBGlobalTableProvider,
  client: DynamoDBClient,
  tableArn: string,
  resourceType: string,
  id: string,
  oldTagsRaw: unknown,
  newTagsRaw: unknown,
  maskSecrets: SecretMasker = (text) => text,
  region?: string
): Promise<void> {
  // Unsettled Replicas: re-send every template tag, but remove only recorded tags the template
  // dropped, never live-only ones.
  const { plan, toSet } = planningTagsOf([replicaTagHolder(region ?? '')], () => {
    const plan = planTagDiff(oldTagsRaw, newTagsRaw);
    const all = isUnsettled('Replicas') ? planTagDiff(undefined, newTagsRaw).set : undefined;
    return { plan, toSet: all ?? plan.set };
  });
  const tagWarning = tagPlanWarning(plan, resourceType, id);
  if (tagWarning !== undefined) {
    this.logger.warn(maskSecrets(tagWarning));
  }
  const tagsToAdd = [...toSet].map(([k, v]) => ({ Key: k, Value: v }));
  const tagsToRemove = plan.remove;
  if (tagsToRemove.length > 0 || tagsToAdd.length > 0) markUnsettled('Replicas');

  if (tagsToRemove.length > 0) {
    await sendAfterTableTags(
      () => client.send(new UntagResourceCommand({ ResourceArn: tableArn, TagKeys: tagsToRemove })),
      (message) => this.logger.warn(message)
    );
    recordTagWrite('AWS::DynamoDB::GlobalTable', tableArn, [], tagsToRemove);
    this.logger.debug(
      maskSecrets(`Removed ${tagsToRemove.length} tag(s) from DynamoDB GlobalTable ${tableArn}`)
    );
  }
  if (tagsToAdd.length > 0) {
    await sendAfterTableTags(
      () => client.send(new TagResourceCommand({ ResourceArn: tableArn, Tags: tagsToAdd })),
      (message) => this.logger.warn(message)
    );
    recordTagWrite(
      'AWS::DynamoDB::GlobalTable',
      tableArn,
      tagsToAdd.map((t) => [t.Key, t.Value] as const),
      []
    );
    if (region !== undefined && REGION_SEGMENT.test(region)) {
      let recordedKeys: Set<string> | undefined;
      try {
        recordedKeys = new Set([...compareTagLists(undefined, oldTagsRaw).set.keys()]);
      } catch {
        recordedKeys = undefined;
      }
      if (recordedKeys !== undefined) {
        markAttemptedItems(
          `Replicas[${region}].Tags`,
          tagsToAdd.map((t) => t.Key).filter((key) => !recordedKeys.has(key))
        );
      }
    }
    this.logger.debug(
      maskSecrets(`Added/updated ${tagsToAdd.length} tag(s) on DynamoDB GlobalTable ${tableArn}`)
    );
  }
}

function declaredReplicaRegions(bag: Record<string, unknown>): string[] {
  const replicas = bag['Replicas'];
  if (!Array.isArray(replicas)) return [];
  return replicas.flatMap((r: unknown) => {
    const region =
      typeof r === 'object' && r !== null ? (r as Record<string, unknown>)['Region'] : undefined;
    return typeof region === 'string' ? [region] : [];
  });
}

async function gsiImmutableNamesStillPending(
  client: Pick<DynamoDBClient, 'send'>,
  tableName: string,
  names: string[],
  desiredIndexes: unknown,
  onReadFailure: (error: unknown) => void
): Promise<string[]> {
  let live: readonly { IndexName?: string | undefined }[] | undefined;
  try {
    live = (await client.send(new DescribeTableCommand({ TableName: tableName }))).Table
      ?.GlobalSecondaryIndexes;
  } catch (error) {
    onReadFailure(error);
    return names;
  }
  const desired = Array.isArray(desiredIndexes) ? desiredIndexes : [];
  return names.filter((name) => {
    const liveIndex = live?.find((index) => index.IndexName === name);
    const desiredIndex = desired.find((entry) => asRecord(entry)?.['IndexName'] === name);
    return liveIndex === undefined || gsiImmutableMembersChanged(liveIndex, desiredIndex);
  });
}
