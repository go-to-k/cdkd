import type { AttributeDefinition, KeySchemaElement } from '@aws-sdk/client-dynamodb';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { ttlEnableWithoutNameRefusal } from '../../dynamodb-ttl.js';
import { generatedNameFor } from '../../resource-name.js';
import {
  configBooleanRefusal,
  readConfigString,
  replayWarn,
  requireConfigString,
} from '../../config-shape.js';
import type { CreateContext } from '../../../types/resource.js';
import type { CfnTagEntry } from '../../tag-list.js';
import {
  refuseMalformedReplicaTags,
  disassociationProtectionRefusal,
  replicaSettingsShapeRefusal,
} from './replica-shape.js';
import {
  DEFAULT_BILLING_MODE,
  observedBillingMode,
  unobservedReplayBillingMode,
} from './billing-removal.js';
import { unusableGlobalSecondaryIndexes } from './gsi.js';
import { undeclaredBillingCapacityRefusal } from './undeclared-billing.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';

export function wrapReplicaSettingsError(
  mask: (text: string) => string,
  logicalId: string,
  resourceType: string,
  refusal: string
): ProvisioningError {
  return new ProvisioningError(
    mask(
      `AWS::DynamoDB::GlobalTable ${logicalId}: ${refusal}. Nothing was ` +
        `created; fix the template value`
    ),
    resourceType,
    logicalId
  );
}

export interface GlobalTableCreatePreflight {
  desiredReplicaTags: Map<Record<string, unknown>, CfnTagEntry[]>;
  tableName: string;
  keySchema: KeySchemaElement[];
  attributeDefinitions: AttributeDefinition[];
  billingMode: string;
  billingModeSubstituted: boolean;
  billingModeAbsentOnReplay: boolean;
  stream: { viewType: string; substituted: boolean } | undefined;
}

/** Also runs before a replacement's delete; keep the checks in `create()`'s order. */
export function createPreflight(
  this: DynamoDBGlobalTableProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): GlobalTableCreatePreflight {
  const log = this.operationSinks(context, [
    [properties['TableName'], properties['TableName'] as string | undefined],
  ]);
  const warn = log.warn;
  const desiredReplicaTags = refuseMalformedReplicaTags(properties, resourceType, logicalId);
  const disassociationRefusal = disassociationProtectionRefusal(properties, undefined, logicalId);
  if (disassociationRefusal !== undefined) {
    if (context?.replayingState !== true) {
      throw new ProvisioningError(log.mask(disassociationRefusal), resourceType, logicalId);
    }
    warn(`${disassociationRefusal} Proceeding: this create replays a cdkd state record.`);
  }

  const tableName =
    (properties['TableName'] as string | undefined) ||
    generatedNameFor('AWS::DynamoDB::GlobalTable', logicalId);
  const keySchema = properties['KeySchema'] as KeySchemaElement[] | undefined;
  const attributeDefinitions = properties['AttributeDefinitions'] as
    | AttributeDefinition[]
    | undefined;

  if (!keySchema) {
    throw new ProvisioningError(
      `KeySchema is required for DynamoDB GlobalTable ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  if (!attributeDefinitions) {
    throw new ProvisioningError(
      `AttributeDefinitions is required for DynamoDB GlobalTable ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  let billingMode: string;
  let billingModeSubstituted = false;
  let billingModeAbsentOnReplay = false;
  try {
    const billingReplayWarn = replayWarn(log, context).onUnusable;
    const observed = observedBillingMode(context?.restoredObservedProperties);
    billingMode = requireConfigString(
      properties['BillingMode'],
      billingReplayWarn
        ? (observed ?? unobservedReplayBillingMode(properties))
        : DEFAULT_BILLING_MODE,
      'AWS::DynamoDB::GlobalTable BillingMode',
      billingReplayWarn
        ? {
            onUnusable: (message) => {
              billingModeSubstituted = true;
              billingReplayWarn(message);
            },
          }
        : {}
    );
    // A restored reading re-creates the recorded table, so its record stays whole.
    if (billingReplayWarn && properties['BillingMode'] === undefined && observed === undefined) {
      // Strip the unsent capacity blocks, but do not record a `BillingMode` the state record
      // lacks.
      billingModeAbsentOnReplay = true;
      warn(
        `AWS::DynamoDB::GlobalTable ${logicalId}: the state record declares no BillingMode and ` +
          `holds no reading of the table's mode, so this replay creates the table ` +
          `${billingMode}. If that is not the mode it had, set the mode in the template and ` +
          `redeploy.`
      );
    }
  } catch (error) {
    throw new ProvisioningError(
      log.mask(describeAwsFailure(error).detail),
      resourceType,
      logicalId,
      undefined,
      error instanceof Error ? error : undefined
    );
  }

  // `!= null`, not truthiness: `''` is malformed and must not fall through to auto-enable.
  const streamSpecInput = properties['StreamSpecification'] as Record<string, unknown> | undefined;
  let stream: { viewType: string; substituted: boolean } | undefined;
  if (streamSpecInput != null) {
    let streamViewType: string;
    // Record the substituted value actually sent, or the malformed one stays in state as permanent
    // drift.
    let streamSpecSubstituted = false;
    try {
      const replayDowngrade = replayWarn(log, context).onUnusable;
      streamViewType = readConfigString(
        streamSpecInput,
        'StreamViewType',
        'NEW_AND_OLD_IMAGES',
        'AWS::DynamoDB::GlobalTable StreamSpecification',
        replayDowngrade
          ? {
              onUnusable: (message) => {
                streamSpecSubstituted = true;
                replayDowngrade(message);
              },
            }
          : {}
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
    stream = { viewType: streamViewType, substituted: streamSpecSubstituted };
  }

  if (!replayWarn(log, context).onUnusable) {
    try {
      unusableGlobalSecondaryIndexes(properties, undefined, log.mask);
    } catch (error) {
      throw new ProvisioningError(
        log.mask(describeAwsFailure(error).detail),
        resourceType,
        logicalId,
        undefined,
        error instanceof Error ? error : undefined
      );
    }
  }

  if (context?.replayingState !== true) {
    const undeclaredRefusal = undeclaredBillingCapacityRefusal(properties);
    if (undeclaredRefusal !== undefined) {
      throw wrapReplicaSettingsError(log.mask, logicalId, resourceType, undeclaredRefusal);
    }
  }

  // Refuse a non-boolean `SSEEnabled`: the fallback would ENABLE encryption. Only a state replay,
  // which the user cannot edit, warns and takes it.
  const sseEnabledRefusal = configBooleanRefusal(
    properties['SSESpecification'],
    'SSEEnabled',
    'AWS::DynamoDB::GlobalTable SSESpecification'
  );
  if (sseEnabledRefusal !== undefined) {
    const onReplay = replayWarn(log, context).onUnusable;
    if (!onReplay) {
      throw new ProvisioningError(
        log.mask(
          `AWS::DynamoDB::GlobalTable ${logicalId}: ${sseEnabledRefusal}. Nothing was created; ` +
            `fix the template value`
        ),
        resourceType,
        logicalId
      );
    }
    onReplay(`${sseEnabledRefusal}. Encryption is enabled, the block's default.`);
  }
  // cfn-verdict: ddb-gt-ttl-enable-without-name (dated in scripts/cfn-verdicts.ts, #8006)
  const ttlRefusal = ttlEnableWithoutNameRefusal(
    properties['TimeToLiveSpecification'],
    'AWS::DynamoDB::GlobalTable TimeToLiveSpecification'
  );
  if (ttlRefusal !== undefined) {
    const onReplay = replayWarn(log, context).onUnusable;
    if (!onReplay) {
      throw new ProvisioningError(
        log.mask(
          `AWS::DynamoDB::GlobalTable ${logicalId}: ${ttlRefusal}. Nothing was created; ` +
            `fix the template value`
        ),
        resourceType,
        logicalId
      );
    }
    onReplay(`${ttlRefusal}. The table is created without TimeToLive.`);
  }
  const replicaShapeRefusal = replicaSettingsShapeRefusal(properties, undefined);
  if (replicaShapeRefusal !== undefined && !replayWarn(log, context).onUnusable) {
    throw wrapReplicaSettingsError(log.mask, logicalId, resourceType, replicaShapeRefusal);
  }
  return {
    desiredReplicaTags,
    tableName,
    keySchema,
    attributeDefinitions,
    billingMode,
    billingModeSubstituted,
    billingModeAbsentOnReplay,
    stream,
  };
}
