import {
  DescribeTableCommand,
  type StreamSpecification,
  type UpdateTableCommandInput,
} from '@aws-sdk/client-dynamodb';
import { ProvisioningError } from '../../../utils/error-handler.js';
import {
  configBooleanRefusal,
  configStringRefusal,
  readConfigString,
  requireConfigString,
} from '../../config-shape.js';
import { coerceWarmThroughput, type WarmThroughputSpec } from '../../dynamodb-warm-throughput.js';
import { planVectorIndexUpdates, vectorIndexesShapeDetail } from '../../dynamodb-vector-indexes.js';
import { maskLeafValue } from './projection.js';
import {
  localReplicaEntry,
  extractLocalDeletionProtection,
  readReplicaKmsMasterKeyId,
  isKmsKeyArn,
  tableClassToSend,
  toSdkTableSseSpecification,
  toSdkTableSseUpdate,
  extractLocalTableClass,
} from './replica-shape.js';
import {
  derivePerCallProvisionedThroughput,
  declaredCrossRegions,
  writeSideScaled,
  literalWriteSideMoves,
  readTableCapacityChange,
  asRecord,
} from './capacity.js';
import { warmThroughputDiagnostic, type ThroughputDiagnostic } from './throughput.js';
import {
  billingModeForAbsentDesired,
  declaresNoWriteSide,
  DEFAULT_BILLING_MODE,
  keepLiveWriteAutoScaling,
  liveBillingModeOf,
  staysProvisioned,
} from './billing-removal.js';
import { capacityRemovalRefusal } from './capacity-removal.js';
import { recordedPreviousOf } from '../../cloud-control/unapplied-update.js';
import {
  undeclaredBillingCapacityRefusal,
  undeclaredOnDemandCapacity,
} from './undeclared-billing.js';
import { toSdkGlobalSecondaryIndexes } from './gsi.js';
import {
  toSdkReplicaGlobalSecondaryIndexes,
  toSdkReplicaThroughputOverrides,
  collectTableOnDemandCeilings,
  deepEqual,
} from './gsi-diff.js';
import {
  changedUnlistedRegion,
  recreateReplicaCommand,
  unlistedReplicaRegions,
} from './scalable-target-regions.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import type { UpdateInScopeLocals } from './update.js';

export type UpdatePhasePlanResult = Awaited<ReturnType<typeof updatePhasePlan>>;

export async function updatePhasePlan(
  this: DynamoDBGlobalTableProvider,
  scope: Pick<
    UpdateInScopeLocals,
    | 'physicalId'
    | 'logicalId'
    | 'maskSecrets'
    | 'currentRegion'
    | 'properties'
    | 'previousProperties'
    | 'context'
    | 'warn'
    | 'resourceType'
    | 'log'
    | 'effectiveProperties'
  >
) {
  const {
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
  } = scope;
  let { effectiveProperties } = scope;
  await this.waitForTableActiveAfterUpdate(
    physicalId,
    logicalId,
    undefined,
    undefined,
    maskSecrets
  );
  const describeResp = await this.dynamoDBClient.send(
    new DescribeTableCommand({ TableName: physicalId })
  );
  const tableArn = describeResp.Table?.TableArn;
  const liveHasCrossRegionReplica = (describeResp.Table?.Replicas ?? []).some(
    (r) => r.RegionName !== undefined && r.RegionName !== currentRegion
  );
  // A replicated table needs an auto-scaled write side; refuse before the first write. State-borne
  // bags warn and skip, as a throw strands a revert.
  const declaredRegions = declaredCrossRegions(properties, currentRegion);
  const staysReplicated = liveHasCrossRegionReplica && declaredRegions.length > 0;
  const statePath = context?.replayingState === true || context?.desiredFromAwsReadback === true;
  const liveModeForGuards = liveBillingModeOf(describeResp.Table);
  // Unsettled, the previous side is a reading of AWS, not what a template declared.
  const recordedMode = context?.unsettledProperties?.has('BillingMode')
    ? context.unsettledRecordedValues?.['BillingMode']
    : previousProperties['BillingMode'];
  const undeclaredMode =
    properties['BillingMode'] === undefined
      ? billingModeForAbsentDesired(
          previousProperties,
          liveModeForGuards,
          statePath ? undefined : recordedMode,
          context?.replayingState === true
            ? {
                restoredObservedProperties: context.restoredObservedProperties,
                warn,
                logicalId,
              }
            : undefined
        )
      : undefined;
  const refuseTemplate = (refusal: string): never => {
    throw new ProvisioningError(
      maskSecrets(
        `AWS::DynamoDB::GlobalTable ${logicalId}: ${refusal}. Nothing was applied ` +
          `to the table; fix the template value`
      ),
      resourceType,
      logicalId,
      physicalId
    );
  };
  // Unsettled, the previous side is a reading, which reports no capacity on demand.
  const recordedPrevious = recordedPreviousOf(previousProperties, context);
  const undeclaredCapacity =
    undeclaredMode === undefined
      ? undefined
      : undeclaredOnDemandCapacity(properties, recordedPrevious, undeclaredMode);
  if (undeclaredCapacity !== undefined) {
    // cfn-verdict: ddb-gt-undeclared-mode-on-demand-capacity (dated in scripts/cfn-verdicts.ts, #8006)
    if (undeclaredCapacity.changed && !statePath) refuseTemplate(undeclaredCapacity.message);
    warn(`AWS::DynamoDB::GlobalTable ${logicalId}: ${undeclaredCapacity.message}.`);
  }
  // The guards below ask about the mode this update leaves, not the live one.
  const guardProperties =
    undeclaredMode === undefined ? properties : { ...properties, BillingMode: undeclaredMode };
  const liveCapacityRemoval = statePath
    ? undefined
    : capacityRemovalRefusal(guardProperties, recordedPrevious, liveModeForGuards, currentRegion);
  if (liveCapacityRemoval !== undefined) refuseTemplate(liveCapacityRemoval);
  if (undeclaredMode === 'PROVISIONED' && !statePath) {
    // A table already PROVISIONED with the same gap keeps deploying, unless the record declared the
    // on-demand mode that gap was legal in.
    const known =
      liveModeForGuards === 'PROVISIONED' && recordedPrevious['BillingMode'] !== 'PAY_PER_REQUEST'
        ? recordedPrevious
        : undefined;
    const refusal = undeclaredBillingCapacityRefusal(properties, currentRegion, known);
    if (refusal !== undefined) refuseTemplate(refusal);
  }
  const literalWriteMoves =
    staysReplicated &&
    literalWriteSideMoves(guardProperties, previousProperties, currentRegion, describeResp.Table);
  const addsRegionToLiteral =
    !statePath &&
    staysProvisioned(guardProperties, previousProperties, liveModeForGuards) &&
    !writeSideScaled(properties) &&
    declaredRegions.some(
      (region) => !describeResp.Table?.Replicas?.some((r) => r.RegionName === region)
    );
  if (literalWriteMoves || addsRegionToLiteral) {
    const refusal =
      `AWS::DynamoDB::GlobalTable ${logicalId}: a table with a cross-region replica needs ` +
      `an auto-scaled write side, and this update declares none: CloudFormation refuses a ` +
      `literal WriteCapacityUnits, and DynamoDB refuses every replica update without ` +
      `auto-scaling`;
    if (statePath) {
      warn(`${refusal}. No capacity beyond what a billing flip carries was sent.`);
    } else {
      throw new ProvisioningError(
        maskSecrets(
          `${refusal}. Nothing was applied to the table; declare ` +
            `WriteProvisionedThroughputSettings.WriteCapacityAutoScalingSettings`
        ),
        resourceType,
        logicalId,
        physicalId
      );
    }
  }
  const vectorIndexesChanged = !deepEqual(
    properties['VectorIndexes'],
    previousProperties['VectorIndexes']
  );
  const vectorIndexShape = vectorIndexesShapeDetail(properties['VectorIndexes']);
  if (vectorIndexShape !== undefined && vectorIndexesChanged) {
    warn(`${vectorIndexShape}; the VectorIndexes change was not applied`);
  }
  const vectorIndexPlan =
    vectorIndexShape === undefined && vectorIndexesChanged
      ? planVectorIndexUpdates(
          previousProperties['VectorIndexes'],
          properties['VectorIndexes'],
          describeResp.Table === undefined ? undefined : (describeResp.Table.VectorIndexes ?? [])
        )
      : undefined;
  if (vectorIndexPlan !== undefined && vectorIndexPlan.changed.length > 0) {
    const vectorMessage =
      `AWS::DynamoDB::GlobalTable ${logicalId}: VectorIndexes ` +
      `${vectorIndexPlan.changed.map((name) => maskSecrets(name)).join(', ')} changed ` +
      `definition, which DynamoDB cannot modify in place`;
    if (context?.replayingState !== true && context?.desiredFromAwsReadback !== true) {
      throw new ProvisioningError(
        `${maskSecrets(vectorMessage)}. Nothing was applied to the table; rename the index ` +
          `(so it is dropped and re-created) or revert the change`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    warn(`${vectorMessage}; that change was not applied`);
  }
  const listed = new Set((describeResp.Table?.Replicas ?? []).map((r) => r.RegionName));
  const unlisted = unlistedReplicaRegions(previousProperties, currentRegion, listed);
  const missing = changedUnlistedRegion(
    unlisted,
    properties,
    previousProperties,
    guardProperties['BillingMode'] === 'PAY_PER_REQUEST'
  );
  // Before the first write: a table of this name there is another one, and a rollback of any
  // write would make the replica again.
  if (missing !== undefined) {
    const message =
      `AWS lists no replica of ${maskSecrets(physicalId)} in ${missing}, so its changed ` +
      `settings cannot be applied`;
    if (statePath) {
      warn(`${message}; the rest of this update goes on.`);
    } else {
      throw new ProvisioningError(
        `${message}. Nothing was applied to the table; remove ${missing} from Replicas, or ` +
          `make the replica again and deploy: ` +
          recreateReplicaCommand(maskSecrets, physicalId, currentRegion, missing),
        resourceType,
        logicalId,
        physicalId
      );
    }
  }
  const extractLocalTags = (props: Record<string, unknown>): unknown => {
    const local = localReplicaEntry(props, currentRegion);
    return local?.['Tags'];
  };
  if (tableArn) {
    await this.applyTagDiff(
      tableArn,
      resourceType,
      logicalId,
      extractLocalTags(previousProperties),
      extractLocalTags(properties),
      maskSecrets,
      currentRegion
    );
  }
  // A WarmThroughput still UPDATING reports the OLD value.
  const liveWarmByIndexName = new Map<string, WarmThroughputSpec>();
  for (const liveGsi of describeResp.Table?.GlobalSecondaryIndexes ?? []) {
    const name = liveGsi.IndexName;
    const warm = liveGsi.WarmThroughput;
    if (typeof name !== 'string' || !warm) continue;
    const spec: WarmThroughputSpec = {};
    if (warm.ReadUnitsPerSecond !== undefined) spec.ReadUnitsPerSecond = warm.ReadUnitsPerSecond;
    if (warm.WriteUnitsPerSecond !== undefined) {
      spec.WriteUnitsPerSecond = warm.WriteUnitsPerSecond;
    }
    if (Object.keys(spec).length > 0) liveWarmByIndexName.set(name, spec);
  }
  // An absent or junk recorded BillingMode takes the live mode; DynamoDB rejects a same-mode
  // UpdateTable with no capacity change.
  const recordedOldBilling = previousProperties['BillingMode'];
  const recordedOldBillingAbsent = recordedOldBilling === undefined;
  const recordedOldBillingUsable =
    typeof recordedOldBilling === 'string' && recordedOldBilling.trim() !== '';
  // An absent BillingModeSummary means PROVISIONED.
  const rawLiveBillingMode = describeResp.Table?.BillingModeSummary?.BillingMode;
  const reportedBillingMode =
    rawLiveBillingMode === 'PROVISIONED' || rawLiveBillingMode === 'PAY_PER_REQUEST'
      ? rawLiveBillingMode
      : undefined;
  const liveBillingMode = reportedBillingMode ?? 'PROVISIONED';
  const desiredDeclaresBillingMode = properties['BillingMode'] !== undefined;
  const seedAbsentFromLive = recordedOldBillingAbsent && desiredDeclaresBillingMode;
  const oldBilling =
    desiredDeclaresBillingMode && recordedOldBillingUsable
      ? (recordedOldBilling as string)
      : liveBillingMode;
  if (!recordedOldBillingUsable && !recordedOldBillingAbsent) {
    warn(
      `AWS::DynamoDB::GlobalTable ${logicalId}: the recorded previous BillingMode ` +
        `is unusable (${JSON.stringify(
          maskLeafValue(recordedOldBilling, maskSecrets)
        )}) — using the table's ` +
        `actual billing mode (${oldBilling}) as the comparison baseline for this ` +
        `update so a corrected template does not issue a same-mode UpdateTable.`
    );
  }
  if (seedAbsentFromLive && oldBilling !== properties['BillingMode']) {
    warn(
      `AWS::DynamoDB::GlobalTable ${logicalId}: the cdkd state record declares no ` +
        `BillingMode — using ${oldBilling} as the comparison baseline for this update ` +
        `(${
          reportedBillingMode !== undefined
            ? 'the mode DescribeTable reports'
            : 'inferred: DescribeTable reports no BillingModeSummary, which means the ' +
              'table was created without an explicit mode'
        }), so a template declaring a different mode still applies the flip instead of ` +
        `comparing equal to the create-path default.`
    );
  }
  // An unusable desired BillingMode keeps the previous mode; taking the default would silently flip
  // the table.
  let billingUnusable = false;
  const requestedBilling = requireConfigString(
    properties['BillingMode'],
    DEFAULT_BILLING_MODE,
    'AWS::DynamoDB::GlobalTable BillingMode',
    {
      onUnusable: (message) => {
        billingUnusable = true;
        warn(
          `AWS::DynamoDB::GlobalTable ${logicalId}: ${message} The mode this update ` +
            `compared against (${oldBilling}) is kept for this update rather than ` +
            `flipped to the default.`
        );
      },
    }
  );
  const newBilling = undeclaredMode ?? (billingUnusable ? oldBilling : requestedBilling);
  const keepLiveWriteScaling =
    statePath &&
    oldBilling === 'PROVISIONED' &&
    newBilling === 'PROVISIONED' &&
    writeSideScaled(previousProperties) &&
    declaresNoWriteSide(properties) &&
    keepLiveWriteAutoScaling(
      context?.replayingState === true,
      context?.restoredObservedProperties,
      warn,
      logicalId
    );
  // Require PAY_PER_REQUEST on both sides: DynamoDB rejects OnDemandThroughput on a PROVISIONED
  // table.
  const onDemandCeilingLive = oldBilling === 'PAY_PER_REQUEST' && newBilling === 'PAY_PER_REQUEST';
  // Collect diagnostics for the desired side only, before the first mutating call.
  const diagnostics: ThroughputDiagnostic[] = [];
  if (!deepEqual(properties['WarmThroughput'], previousProperties['WarmThroughput'])) {
    const warmUpdateDiagnostic = warmThroughputDiagnostic(
      properties['WarmThroughput'],
      coerceWarmThroughput(properties['WarmThroughput']),
      undefined
    );
    if (warmUpdateDiagnostic) diagnostics.push(warmUpdateDiagnostic);
  }
  const desiredCeilings = collectTableOnDemandCeilings(
    properties,
    currentRegion,
    diagnostics,
    maskSecrets
  );
  const flippingToProvisioned = oldBilling !== newBilling && newBilling === 'PROVISIONED';
  if (flippingToProvisioned) {
    derivePerCallProvisionedThroughput(properties, currentRegion, 'seed', diagnostics, maskSecrets);
  }
  const tableCapacityChange =
    !literalWriteMoves &&
    oldBilling === 'PROVISIONED' &&
    newBilling === 'PROVISIONED' &&
    liveBillingMode === 'PROVISIONED'
      ? readTableCapacityChange(
          properties,
          previousProperties,
          currentRegion,
          diagnostics,
          maskSecrets
        )
      : undefined;
  // Unusable desired GSI list: suppress the whole GSI diff, or an empty list would DELETE every
  // live index.
  let desiredGsiUnusable = false;
  const onUnusableGsiBlock = (message: string): void => {
    desiredGsiUnusable = true;
    warn(
      `AWS::DynamoDB::GlobalTable ${logicalId}: ${message} No GlobalSecondaryIndexes ` +
        `change is applied by this update; the table's existing indexes are left untouched.`
    );
  };
  // Unusable previous GSI list: baseline from live indexes; suppressing the diff would permanently
  // lose a later corrected GSI add.
  let previousGsiUnusable = false;
  const onUnusablePreviousGsiBlock = (message: string): void => {
    previousGsiUnusable = true;
    warn(
      `AWS::DynamoDB::GlobalTable ${logicalId}: ${message} (recorded in cdkd state, ` +
        `not in the template) — using the table's LIVE indexes as the comparison ` +
        `baseline for this update, so a corrected template still applies.`
    );
  };
  const liveIndexNames = new Set(
    (describeResp.Table?.GlobalSecondaryIndexes ?? [])
      .map((live) => live.IndexName)
      .filter((name): name is string => typeof name === 'string')
  );
  const desiredSdkIndexes = toSdkGlobalSecondaryIndexes(
    properties,
    currentRegion,
    newBilling,
    'min',
    flippingToProvisioned ? undefined : diagnostics,
    onUnusableGsiBlock,
    maskSecrets
  );
  if (flippingToProvisioned) {
    toSdkGlobalSecondaryIndexes(
      properties,
      currentRegion,
      newBilling,
      'seed',
      diagnostics,
      onUnusableGsiBlock,
      maskSecrets
    );
  }
  for (const replica of (properties['Replicas'] ?? []) as Array<Record<string, unknown>>) {
    const replicaRegion = asRecord(replica)?.['Region'];
    if (typeof replicaRegion !== 'string' || replicaRegion === currentRegion) continue;
    toSdkReplicaGlobalSecondaryIndexes(
      replica['GlobalSecondaryIndexes'],
      newBilling,
      diagnostics,
      maskSecrets
    );
    toSdkReplicaThroughputOverrides(replica, newBilling, diagnostics, {}, maskSecrets);
  }
  this.reportThroughputDiagnostics(diagnostics, logicalId, physicalId, maskSecrets);
  let deferredSseUpdate: UpdateTableCommandInput['SSESpecification'];
  let deferredSseFromTemplate = false;
  let keylessSseFromTemplate = false;
  // Compare DeletionProtection against AWS too: state can record intent that AWS never received.
  const newDpe = extractLocalDeletionProtection(properties, currentRegion);
  const oldDpe = extractLocalDeletionProtection(previousProperties, currentRegion);
  const awsDpe = describeResp.Table?.DeletionProtectionEnabled;
  const flatUpdate: UpdateTableCommandInput = { TableName: physicalId };
  let flatChanged = false;
  let tableClassUpdate: UpdateTableCommandInput['TableClass'];
  let sseUpdate: UpdateTableCommandInput['SSESpecification'];
  let sseFromTemplate = false;
  let tableClassFromTemplate = false;
  const dpeDiffersFromState = newDpe !== oldDpe;
  const dpeDiffersFromAws =
    newDpe !== undefined && typeof awsDpe === 'boolean' && Boolean(newDpe) !== awsDpe;
  if (dpeDiffersFromState || dpeDiffersFromAws) {
    const templateExplicitlySetsDpe = newDpe !== undefined;
    const flippingTrueToFalse =
      (oldDpe === true || awsDpe === true) && Boolean(newDpe ?? false) === false;
    if (flippingTrueToFalse && !templateExplicitlySetsDpe) {
      warn(
        `Auto-disabling DeletionProtectionEnabled on ${physicalId}: ` +
          `the CDK code does not set 'deletionProtection: true' but AWS ` +
          `has it enabled. AWS will accept DeleteTable on this resource ` +
          `after this deploy. ` +
          `If you meant to keep protection on, set ` +
          `'deletionProtection: true' in your CDK code; ` +
          `if you meant to disable it explicitly, set ` +
          `'deletionProtection: false' to silence this warning.`
      );
    }
    flatUpdate.DeletionProtectionEnabled = Boolean(newDpe ?? false);
    flatChanged = true;
  }
  const tableClassChange = tableClassToSend(
    extractLocalTableClass(previousProperties, currentRegion),
    extractLocalTableClass(properties, currentRegion)
  );
  const declaredTableClass = extractLocalTableClass(properties, currentRegion);
  const liveTableClass = describeResp.Table?.TableClassSummary?.TableClass ?? 'STANDARD';
  if (tableClassChange !== undefined) {
    tableClassUpdate = tableClassChange;
    tableClassFromTemplate = true;
  } else if (declaredTableClass !== undefined && declaredTableClass !== liveTableClass) {
    tableClassUpdate = declaredTableClass as UpdateTableCommandInput['TableClass'];
  }
  const newLocalKmsKey = readReplicaKmsMasterKeyId(localReplicaEntry(properties, currentRegion));
  const previousLocalKmsKey = readReplicaKmsMasterKeyId(
    localReplicaEntry(previousProperties, currentRegion)
  );
  if (
    properties['SSESpecification'] !== undefined &&
    (!deepEqual(properties['SSESpecification'], previousProperties['SSESpecification']) ||
      newLocalKmsKey !== previousLocalKmsKey) &&
    !(
      previousProperties['SSESpecification'] !== undefined &&
      deepEqual(
        toSdkTableSseUpdate(properties['SSESpecification'], newLocalKmsKey),
        toSdkTableSseUpdate(previousProperties['SSESpecification'], previousLocalKmsKey)
      )
    )
  ) {
    sseUpdate = toSdkTableSseUpdate(properties['SSESpecification'], newLocalKmsKey);
    sseFromTemplate = true;
  } else if (
    properties['SSESpecification'] === undefined &&
    previousProperties['SSESpecification'] !== undefined &&
    toSdkTableSseSpecification(previousProperties['SSESpecification'], undefined).Enabled
  ) {
    // Removing SSESpecification resets to the AWS owned key (Enabled: false), as CloudFormation
    // does.
    sseUpdate = { Enabled: false };
    sseFromTemplate = true;
  } else if (
    isKmsKeyArn(newLocalKmsKey) &&
    properties['SSESpecification'] !== undefined &&
    configBooleanRefusal(
      properties['SSESpecification'],
      'SSEEnabled',
      'AWS::DynamoDB::GlobalTable SSESpecification'
    ) === undefined &&
    toSdkTableSseSpecification(properties['SSESpecification'], undefined).Enabled &&
    describeResp.Table?.SSEDescription?.KMSMasterKeyArn !== newLocalKmsKey
  ) {
    sseUpdate = toSdkTableSseUpdate(properties['SSESpecification'], newLocalKmsKey);
  }
  if (
    properties['StreamSpecification'] !== undefined &&
    !deepEqual(properties['StreamSpecification'], previousProperties['StreamSpecification'])
  ) {
    // A malformed StreamSpecification is skipped, never defaulted: a default would re-point or
    // enable a live stream.
    let streamSpecUnusable = false;
    const streamViewType = readConfigString(
      properties['StreamSpecification'],
      'StreamViewType',
      'NEW_AND_OLD_IMAGES',
      'AWS::DynamoDB::GlobalTable StreamSpecification',
      {
        onUnusable: (message) => {
          streamSpecUnusable = true;
          warn(
            `AWS::DynamoDB::GlobalTable ${logicalId}: ${message} The table's existing ` +
              `stream configuration is left untouched for this update rather than ` +
              `re-pointed at the default.`
          );
        },
      }
    );
    const liveStreamSpec = describeResp.Table?.StreamSpecification;
    const alreadyLive =
      liveStreamSpec?.StreamEnabled === true && liveStreamSpec.StreamViewType === streamViewType;
    if (!streamSpecUnusable) {
      if (alreadyLive) {
        this.logger.debug(
          log.mask(
            `${logicalId}: StreamSpecification already live as ${streamViewType}; not re-sent`
          )
        );
      } else {
        flatUpdate.StreamSpecification = {
          StreamEnabled: true,
          StreamViewType: streamViewType,
        } as StreamSpecification;
        flatChanged = true;
      }
    } else {
      // Record the validated previous value, or drop the key. No canonicalize twin: it would read
      // as a removal and disable the live stream.
      const previousStreamSpec = previousProperties['StreamSpecification'];
      const previousStreamSpecUsable =
        previousStreamSpec !== undefined &&
        previousStreamSpec !== null &&
        configStringRefusal(
          previousStreamSpec,
          'StreamViewType',
          'NEW_AND_OLD_IMAGES',
          'AWS::DynamoDB::GlobalTable StreamSpecification'
        ) === undefined;
      effectiveProperties = { ...(effectiveProperties ?? properties) };
      if (previousStreamSpecUsable) {
        // Copy, don't alias: the rollback executor spreads the returned bag shallowly.
        effectiveProperties['StreamSpecification'] = {
          ...(previousStreamSpec as Record<string, unknown>),
        };
      } else {
        delete effectiveProperties['StreamSpecification'];
      }
    }
  }
  return {
    describeResp,
    tableArn,
    liveHasCrossRegionReplica,
    staysReplicated,
    literalWriteMoves,
    vectorIndexPlan,
    liveWarmByIndexName,
    recordedOldBilling,
    liveBillingMode,
    oldBilling,
    billingUnusable,
    newBilling,
    keepLiveWriteScaling,
    onDemandCeilingLive,
    desiredCeilings,
    tableCapacityChange,
    desiredGsiUnusable,
    onUnusableGsiBlock,
    previousGsiUnusable,
    onUnusablePreviousGsiBlock,
    liveIndexNames,
    listed,
    unlisted,
    desiredSdkIndexes,
    deferredSseUpdate,
    deferredSseFromTemplate,
    keylessSseFromTemplate,
    flatUpdate,
    flatChanged,
    tableClassUpdate,
    sseUpdate,
    sseFromTemplate,
    tableClassFromTemplate,
    effectiveProperties,
  };
}
