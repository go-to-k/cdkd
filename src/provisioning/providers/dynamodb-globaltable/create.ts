import { CreateTableCommand } from '@aws-sdk/client-dynamodb';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { reportCreatedResource } from '../../created-resource-sink.js';
import type {
  ResourceCreateResult,
  CreateContext,
  RefuseCreateAfterReadsContext,
  SecretMasker,
} from '../../../types/resource.js';
import type { AutoScalingTargetSpec } from './capacity.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import { createPhaseCommit } from './create-commit.js';
import { createPreflight } from './create-preflight.js';
import { createRequestPlan } from './create-request.js';
import { readLimitsOf, type DeployRegionReadLimits } from './replica-limit-updates.js';
import type { VectorIndex } from '@aws-sdk/client-dynamodb';
import type { CfnTagEntry } from '../../tag-list.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';

export interface CreateLocals {
  tableName: string;
  logicalId: string;
  maskSecrets: SecretMasker;
  createVectorIndexes: VectorIndex[] | undefined;
  billingMode: string;
  wiringProperties: Record<string, unknown>;
  currentRegion: string;
  wiringReplicas: Record<string, unknown>[];
  registeredBeforeReplicas: AutoScalingTargetSpec[];
  replicas: Record<string, unknown>[];
  desiredReplicaTags: Map<Record<string, unknown>, CfnTagEntry[]>;
  resourceType: string;
  log: MaskedLogSinks;
  context: CreateContext | undefined;
  warn: (message: string) => void;
  properties: Record<string, unknown>;
  effectiveProperties: Record<string, unknown> | undefined;
  createdTableId: string | undefined;
  deployReadLimits: DeployRegionReadLimits;
}

export async function create(
  this: DynamoDBGlobalTableProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const log = this.operationSinks(context, [
    [properties['TableName'], properties['TableName'] as string | undefined],
  ]);
  const maskSecrets: SecretMasker = log.mask;
  const warn = log.warn;
  log.debug(`Creating DynamoDB GlobalTable ${logicalId}`);
  const preflight = createPreflight.call(this, logicalId, resourceType, properties, context);
  const { desiredReplicaTags, tableName } = preflight;
  const {
    billingMode,
    currentRegion,
    replicas,
    createParams,
    effectiveProperties,
    wiringProperties,
    wiringReplicas,
    createVectorIndexes,
  } = await createRequestPlan.call(
    this,
    logicalId,
    resourceType,
    properties,
    context,
    log,
    preflight
  );

  let registeredBeforeReplicas: AutoScalingTargetSpec[] = [];

  let createdTableId: string | undefined;
  try {
    const createOut = await (
      await this.getCreateClient()
    ).send(new CreateTableCommand(createParams));
    createdTableId = createOut?.TableDescription?.TableId;
    // Report before the ACTIVE wait.
    reportCreatedResource(logicalId, resourceType, tableName, createdTableId);
    log.debug(`CreateTable initiated for ${log.value(tableName)}, waiting for ACTIVE`);
  } catch (error) {
    // No cleanup: a failed CreateTable leaves no table attributable to this create, though a 5xx
    // may hide a committed one.
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create DynamoDB GlobalTable ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          tableName,
          cause
        )
    );
  }

  return createPhaseCommit.call(this, {
    tableName,
    logicalId,
    maskSecrets,
    createVectorIndexes,
    billingMode,
    wiringProperties,
    currentRegion,
    wiringReplicas,
    registeredBeforeReplicas,
    replicas,
    desiredReplicaTags,
    resourceType,
    log,
    context,
    warn,
    properties,
    effectiveProperties,
    createdTableId,
    deployReadLimits: readLimitsOf(createParams),
  });
}

/** No AWS calls: a destroy-then-create replacement runs this before its delete. */
export async function refuseCreateAfterReads(
  this: DynamoDBGlobalTableProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: RefuseCreateAfterReadsContext
): Promise<void> {
  const log = this.operationSinks(context, [
    [properties['TableName'], properties['TableName'] as string | undefined],
  ]);
  const preflight = createPreflight.call(this, logicalId, resourceType, properties, context);
  await createRequestPlan.call(this, logicalId, resourceType, properties, context, log, preflight);
}
