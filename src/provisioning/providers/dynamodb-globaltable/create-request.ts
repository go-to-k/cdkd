import {
  type CreateTableCommandInput,
  type GlobalSecondaryIndex,
  type GlobalTableSettingsReplicationMode,
  type LocalSecondaryIndex,
  type OnDemandThroughput,
  type StreamSpecification,
  type Tag,
  type VectorIndex,
} from '@aws-sdk/client-dynamodb';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { replayWarn } from '../../config-shape.js';
import { coerceWarmThroughput } from '../../dynamodb-warm-throughput.js';
import { vectorIndexesForCreate } from '../../dynamodb-vector-indexes.js';
import type { CreateContext, SecretMasker } from '../../../types/resource.js';
import {
  localReplicaEntry,
  readReplicationMode,
  replicaPolicyOnCreateRefusal,
  extractLocalDeletionProtection,
  readReplicaKmsMasterKeyId,
  toSdkTableSseSpecification,
  extractLocalTableClass,
} from './replica-shape.js';
import {
  derivePerCallProvisionedThroughput,
  withdrawReplicaIndexBlocks,
  STREAM_SPECIFICATION_KEY,
  replicationImpliedStreamSpecification,
  collectDesiredKeyAttributeNames,
  asRecord,
} from './capacity.js';
import { warmThroughputDiagnostic, type ThroughputDiagnostic } from './throughput.js';
import { toSdkGlobalSecondaryIndexes, stripProvisionedCapacityKeys } from './gsi.js';
import {
  toSdkReplicaGlobalSecondaryIndexes,
  toSdkReplicaThroughputOverrides,
  collectTableOnDemandCeilings,
} from './gsi-diff.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import { wrapReplicaSettingsError, type GlobalTableCreatePreflight } from './create-preflight.js';
import { modeOfUnreadRecord, undeclaredBillingCapacityRefusal } from './undeclared-billing.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import { withoutRefusedEmptyLists } from '../../refused-empty-lists.js';

export interface CreateRequestPlan {
  currentRegion: string;
  billingMode: string;
  replicas: Array<Record<string, unknown>>;
  createParams: CreateTableCommandInput;
  effectiveProperties: Record<string, unknown> | undefined;
  wiringProperties: Record<string, unknown>;
  wiringReplicas: Array<Record<string, unknown>>;
  createVectorIndexes: VectorIndex[] | undefined;
}

/** No AWS calls: a destroy-then-create replacement runs this before its delete. */
export async function createRequestPlan(
  this: DynamoDBGlobalTableProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context: CreateContext | undefined,
  log: MaskedLogSinks,
  preflight: GlobalTableCreatePreflight
): Promise<CreateRequestPlan> {
  const maskSecrets: SecretMasker = log.mask;
  const warn = log.warn;
  const {
    tableName,
    keySchema,
    attributeDefinitions,
    billingModeSubstituted,
    billingModeUnread,
    stream,
    desiredReplicaTags,
  } = preflight;
  const currentRegion = (await this.dynamoDBClient.config.region()) ?? '';
  if (context?.replayingState !== true) {
    const refusal = undeclaredBillingCapacityRefusal(properties, currentRegion);
    if (refusal !== undefined) {
      throw wrapReplicaSettingsError(log.mask, logicalId, resourceType, refusal);
    }
  }
  const billingMode = billingModeUnread
    ? modeOfUnreadRecord(properties, currentRegion)
    : preflight.billingMode;
  // A malformed mode was already announced with the preflight's choice.
  if (billingModeUnread && (!billingModeSubstituted || billingMode !== preflight.billingMode)) {
    warn(
      `AWS::DynamoDB::GlobalTable ${logicalId}: the state record declares no usable BillingMode ` +
        `and holds no reading of the table's mode, so this replay creates the table ` +
        `${billingMode}. If that is not the mode it had, set the mode in the template and redeploy.`
    );
  }
  const replicas = (properties['Replicas'] as Array<Record<string, unknown>> | undefined) ?? [];

  const createParams: CreateTableCommandInput = {
    TableName: tableName,
    KeySchema: keySchema,
    AttributeDefinitions: attributeDefinitions,
    BillingMode: billingMode as 'PROVISIONED' | 'PAY_PER_REQUEST',
  };

  // Every translation pushes into this; emit all before CreateTable, never after a real table
  // exists.
  const diagnostics: ThroughputDiagnostic[] = [];

  if (billingMode === 'PROVISIONED') {
    createParams.ProvisionedThroughput = derivePerCallProvisionedThroughput(
      properties,
      currentRegion,
      'min',
      diagnostics,
      maskSecrets
    );
  }

  // undefined means record the desired properties; each later substitution composes onto the
  // earlier ones.
  let effectiveProperties: Record<string, unknown> | undefined;

  if (billingModeSubstituted) {
    // Strip unsent PROVISIONED capacity from the record, not on-demand ceilings; no canonicalize
    // twin, which would agree with a malformed template.
    const recorded = { ...properties, BillingMode: billingMode };
    effectiveProperties =
      billingMode === 'PROVISIONED' ? recorded : stripProvisionedCapacityKeys(recorded);
  }

  const hasNonLocalReplica = replicas.some((r) => r['Region'] !== currentRegion);
  const needsStream = hasNonLocalReplica || replicas.length > 1;
  if (stream !== undefined) {
    createParams.StreamSpecification = {
      StreamEnabled: true,
      StreamViewType: stream.viewType,
    } as StreamSpecification;
    if (stream.substituted) {
      effectiveProperties = {
        ...(effectiveProperties ?? properties),
        StreamSpecification: { StreamViewType: stream.viewType },
      };
    }
  } else if (needsStream) {
    // Record the auto-enabled stream; must stay paired with canonicalizeDesiredProperties through
    // the shared predicate.
    const impliedStream = replicationImpliedStreamSpecification(properties);
    if (impliedStream) {
      effectiveProperties = {
        ...(effectiveProperties ?? properties),
        [STREAM_SPECIFICATION_KEY]: impliedStream,
      };
    }
    this.logger.info(
      log.mask(
        `Auto-enabling streams (NEW_AND_OLD_IMAGES) on ${logicalId} — required for cross-region replication`
      )
    );
    createParams.StreamSpecification = {
      StreamEnabled: true,
      StreamViewType: 'NEW_AND_OLD_IMAGES',
    } as StreamSpecification;
  }

  // Call even for null / '' / 0: a truthiness gate would skip the non-array guard and deploy a
  // zero-GSI table.
  let sdkIndexes: GlobalSecondaryIndex[];
  let indexesOmitted = false;
  try {
    // On replay an unusable GSI value omits all indexes; drop the key from the record, since
    // nothing was applied.
    const onUnusableCreateIndexes = replayWarn(log, context).onUnusable;
    sdkIndexes = toSdkGlobalSecondaryIndexes(
      properties,
      currentRegion,
      billingMode,
      'min',
      diagnostics,
      onUnusableCreateIndexes &&
        ((message) => {
          indexesOmitted = true;
          onUnusableCreateIndexes(
            `${message} Omitting the malformed block, so this create carries NO ` +
              `indexes; the same value is REFUSED on a template-path create`
          );
        }),
      maskSecrets
    );
  } catch (error) {
    throw new ProvisioningError(
      log.mask(describeAwsFailure(error).detail),
      resourceType,
      logicalId,
      undefined,
      error instanceof Error ? error : undefined
    );
  }
  // Post-CreateTable wiring must read replicas from this, so omitted index blocks stay omitted.
  let wiringProperties: Record<string, unknown> = properties;
  if (indexesOmitted) {
    effectiveProperties = { ...(effectiveProperties ?? properties) };
    delete effectiveProperties['GlobalSecondaryIndexes'];
    // With no indexes built, withdraw every replica's index block: AWS accepts a cross-region
    // override for a missing index without applying it.
    const recorded = withdrawReplicaIndexBlocks(effectiveProperties['Replicas']);
    if (recorded.changed) effectiveProperties['Replicas'] = recorded.replicas;
    const wired = withdrawReplicaIndexBlocks(properties['Replicas']);
    if (wired.changed) {
      wiringProperties = { ...properties, Replicas: wired.replicas };
      const crossRegion = wired.withdrawnRegions.filter((region) => region !== currentRegion);
      if (crossRegion.length > 0) {
        warn(
          `DynamoDB GlobalTable ${logicalId}: omitting the GlobalSecondaryIndexes ` +
            `overrides of replica(s) ${crossRegion.join(', ')}: they name indexes this ` +
            `create does not build, so there is nothing for them to apply to`
        );
      }
    }
    // AWS rejects unused AttributeDefinitions; prune to the attributes keyed by the table and
    // LocalSecondaryIndexes, which are still sent.
    const keptKeyAttributes = collectDesiredKeyAttributeNames(properties, {
      indexListKeys: ['LocalSecondaryIndexes'],
    });
    // Skip pruning if no key name resolves or definitions are not an array; AWS then rejects
    // genuinely bad input itself.
    if (keptKeyAttributes.size > 0 && Array.isArray(attributeDefinitions)) {
      const prunedAttributeDefinitions = attributeDefinitions.filter((definition) => {
        const name = asRecord(definition)?.['AttributeName'];
        if (typeof name !== 'string') return true;
        return keptKeyAttributes.has(name);
      });
      if (prunedAttributeDefinitions.length !== attributeDefinitions.length) {
        createParams.AttributeDefinitions = prunedAttributeDefinitions;
        // Record the pruned list as a distinct array; no canonicalize twin, so the next update can
        // restore the indexes' definitions.
        effectiveProperties['AttributeDefinitions'] = [...prunedAttributeDefinitions];
      }
    }
  }
  if (sdkIndexes.length > 0) {
    createParams.GlobalSecondaryIndexes = sdkIndexes;
  }
  const sentLocalIndexes = withoutRefusedEmptyLists(resourceType, properties, 'create')[
    'LocalSecondaryIndexes'
  ];
  if (sentLocalIndexes) {
    createParams.LocalSecondaryIndexes = sentLocalIndexes as LocalSecondaryIndex[];
  }
  const createVectorIndexes = vectorIndexesForCreate(properties['VectorIndexes']);
  if (createVectorIndexes !== undefined) createParams.VectorIndexes = createVectorIndexes;
  const warmCoercion = coerceWarmThroughput(properties['WarmThroughput']);
  if (warmCoercion.spec) createParams.WarmThroughput = warmCoercion.spec;
  const warmDiagnostic = warmThroughputDiagnostic(
    properties['WarmThroughput'],
    warmCoercion,
    undefined
  );
  if (warmDiagnostic) diagnostics.push(warmDiagnostic);
  const createMode = readReplicationMode(properties);
  if (createMode.kind === 'usable') {
    createParams.GlobalTableSettingsReplicationMode =
      createMode.mode as GlobalTableSettingsReplicationMode;
  }

  const replicaPolicyRefusal = replicaPolicyOnCreateRefusal(properties, undefined, currentRegion);
  if (replicaPolicyRefusal !== undefined && !replayWarn(log, context).onUnusable) {
    throw wrapReplicaSettingsError(log.mask, logicalId, resourceType, replicaPolicyRefusal);
  }
  if (properties['SSESpecification']) {
    createParams.SSESpecification = toSdkTableSseSpecification(
      properties['SSESpecification'],
      readReplicaKmsMasterKeyId(localReplicaEntry(properties, currentRegion))
    );
  }

  const dpeResolved = extractLocalDeletionProtection(properties, currentRegion);
  if (dpeResolved !== undefined) {
    createParams.DeletionProtectionEnabled = dpeResolved;
  }
  const localTableClass = extractLocalTableClass(properties, currentRegion);
  if (localTableClass !== undefined) {
    createParams.TableClass = localTableClass;
  }

  const createCeilings = collectTableOnDemandCeilings(
    properties,
    currentRegion,
    diagnostics,
    maskSecrets
  );
  const createOnDemand: OnDemandThroughput = {
    ...(createCeilings.read.value !== undefined && {
      MaxReadRequestUnits: createCeilings.read.value,
    }),
    ...(createCeilings.write.value !== undefined && {
      MaxWriteRequestUnits: createCeilings.write.value,
    }),
  };
  if (billingMode !== 'PROVISIONED' && Object.keys(createOnDemand).length > 0) {
    createParams.OnDemandThroughput = createOnDemand;
  }

  const localReplicaForTags = replicas.find((r) => r['Region'] === currentRegion);
  const localReplicaTags =
    localReplicaForTags !== undefined ? desiredReplicaTags.get(localReplicaForTags) : undefined;
  if (localReplicaTags && localReplicaTags.length > 0) {
    createParams.Tags = localReplicaTags.map((t): Tag => ({ Key: t.Key, Value: t.Value }));
  }

  // Report replica diagnostics before the first mutating call; read the same wiringReplicas as the
  // replica-add loop.
  const wiringReplicas =
    (wiringProperties['Replicas'] as Array<Record<string, unknown>> | undefined) ?? [];
  for (const replica of wiringReplicas) {
    const replicaRegion = replica['Region'] as string | undefined;
    if (!replicaRegion || replicaRegion === currentRegion) continue;
    toSdkReplicaGlobalSecondaryIndexes(
      replica['GlobalSecondaryIndexes'],
      billingMode,
      diagnostics,
      maskSecrets
    );
    toSdkReplicaThroughputOverrides(replica, billingMode, diagnostics, {}, maskSecrets);
  }
  this.reportThroughputDiagnostics(diagnostics, logicalId, tableName, maskSecrets);
  return {
    billingMode,
    currentRegion,
    replicas,
    createParams,
    effectiveProperties,
    wiringProperties,
    wiringReplicas,
    createVectorIndexes,
  };
}
