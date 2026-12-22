import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { requireConfigString } from '../../config-shape.js';
import { streamMemberRefusals } from '../../dynamodb-stream-members.js';
import { ttlEnableWithoutNameRefusal } from '../../dynamodb-ttl.js';
import type { UpdateContext, SecretMasker } from '../../../types/resource.js';
import type { DynamoDBTableProvider } from '../dynamodb-table-provider.js';
import { onDemandCeilingRefusal, zeroCapacityIndexRefusal } from './capacity.js';
import { deletionProtectionRefusal, gsiUnsendableChangeRefusal } from './indexes.js';
import {
  mapSSESpecification,
  pointInTimeRecoveryRefusal,
  sseSpecificationRefusal,
} from './table-helpers.js';

export function refuseUnsendableUpdate(
  this: DynamoDBTableProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined,
  maskSecrets: SecretMasker
): { deletionProtectionChanged: boolean; sseChanged: boolean; sseRefusal: string | undefined } {
  if (
    context?.replayingState !== true &&
    context?.desiredFromAwsReadback !== true &&
    JSON.stringify(properties['StreamSpecification']) !==
      JSON.stringify(previousProperties['StreamSpecification'])
  ) {
    const [streamRefusal] = streamMemberRefusals(properties['StreamSpecification']);
    if (streamRefusal !== undefined) {
      throw new ProvisioningError(
        `${streamRefusal}. Nothing was applied to DynamoDB table ${logicalId}; fix the ` +
          `template value`,
        resourceType,
        logicalId,
        physicalId
      );
    }
  }

  if (context?.replayingState !== true && context?.desiredFromAwsReadback !== true) {
    const zeroCapacityRefusal = zeroCapacityIndexRefusal(
      properties,
      previousProperties,
      logicalId,
      maskSecrets
    );
    if (zeroCapacityRefusal !== undefined) {
      throw new ProvisioningError(zeroCapacityRefusal, resourceType, logicalId, physicalId);
    }
  }

  if (
    context?.replayingState !== true &&
    context?.desiredFromAwsReadback !== true &&
    JSON.stringify(properties['BillingMode']) !== JSON.stringify(previousProperties['BillingMode'])
  ) {
    try {
      requireConfigString(
        properties['BillingMode'],
        'PROVISIONED',
        'AWS::DynamoDB::Table BillingMode'
      );
    } catch (error) {
      throw new ProvisioningError(
        `AWS::DynamoDB::Table ${logicalId}: ${
          describeAwsFailure(error).detail
        }. Nothing was applied to the table; fix the template value`,
        resourceType,
        logicalId,
        physicalId,
        error instanceof Error ? error : undefined
      );
    }
  }

  // cfn-verdict: ddb-table-pitr-recovery-period-spelling (dated in scripts/cfn-verdicts.ts, #8006)
  if (
    context?.replayingState !== true &&
    context?.desiredFromAwsReadback !== true &&
    JSON.stringify(properties['PointInTimeRecoverySpecification']) !==
      JSON.stringify(previousProperties['PointInTimeRecoverySpecification'])
  ) {
    const pitrRefusal = pointInTimeRecoveryRefusal(properties['PointInTimeRecoverySpecification']);
    if (pitrRefusal !== undefined) {
      throw new ProvisioningError(
        `AWS::DynamoDB::Table ${logicalId}: ${pitrRefusal}. Nothing was applied to the ` +
          `table; fix the template value`,
        resourceType,
        logicalId,
        physicalId
      );
    }
  }

  if (context?.replayingState !== true && context?.desiredFromAwsReadback !== true) {
    const ceilingRefusal = onDemandCeilingRefusal(properties, previousProperties, logicalId);
    if (ceilingRefusal !== undefined) {
      throw new ProvisioningError(
        `${ceilingRefusal}. Nothing was applied to the table; fix the template value`,
        resourceType,
        logicalId,
        physicalId
      );
    }
  }

  const deletionProtectionChanged =
    JSON.stringify(properties['DeletionProtectionEnabled']) !==
    JSON.stringify(previousProperties['DeletionProtectionEnabled']);
  if (
    deletionProtectionChanged &&
    context?.replayingState !== true &&
    context?.desiredFromAwsReadback !== true
  ) {
    const protectionRefusal = deletionProtectionRefusal(
      properties['DeletionProtectionEnabled'],
      logicalId
    );
    if (protectionRefusal !== undefined) {
      throw new ProvisioningError(
        `${maskSecrets(protectionRefusal)}. Nothing was applied to the table; fix ` +
          `the template value`,
        resourceType,
        logicalId,
        physicalId
      );
    }
  }

  const sseChanged =
    JSON.stringify(properties['SSESpecification']) !==
    JSON.stringify(previousProperties['SSESpecification']);
  const sseRefusal = sseChanged
    ? sseSpecificationRefusal(properties['SSESpecification'], logicalId)
    : undefined;
  // CloudFormation silently keeps the old key when a changed KMSMasterKeyId has no SSEType.
  if (
    sseRefusal === undefined &&
    sseChanged &&
    context?.replayingState !== true &&
    context?.desiredFromAwsReadback !== true
  ) {
    const desiredSse = mapSSESpecification(properties['SSESpecification']);
    const previousSse = mapSSESpecification(previousProperties['SSESpecification']);
    if (
      desiredSse?.Enabled === true &&
      desiredSse.KMSMasterKeyId !== undefined &&
      desiredSse.SSEType === undefined &&
      !sameKmsKeySpelling(desiredSse.KMSMasterKeyId, previousSse?.KMSMasterKeyId)
    ) {
      throw new ProvisioningError(
        maskSecrets(
          `AWS::DynamoDB::Table ${logicalId} SSESpecification names a new KMSMasterKeyId ` +
            `without SSEType. CloudFormation applies that by keeping the table on its ` +
            `current key; cdkd refuses it instead. Declare SSEType: KMS beside ` +
            `KMSMasterKeyId to move the table to the key (an alias and the key it names ` +
            `count as different keys here). Nothing was applied to the ` +
            `table; fix the template value`
        ),
        resourceType,
        logicalId,
        physicalId
      );
    }
  }
  if (
    sseRefusal !== undefined &&
    context?.replayingState !== true &&
    context?.desiredFromAwsReadback !== true
  ) {
    throw new ProvisioningError(
      `${maskSecrets(sseRefusal)}. Nothing was applied to the table; fix the template value`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  // Refuse before any call, state-borne callers too: AWS always rejects both, and a late failure
  // strands changes.
  // cfn-verdict: ddb-table-ttl-attribute-rename (dated in scripts/cfn-verdicts.ts, #8006)
  if (
    JSON.stringify(properties['TimeToLiveSpecification']) !==
    JSON.stringify(previousProperties['TimeToLiveSpecification'])
  ) {
    this.assertNoActiveTtlAttributeNameChange(
      logicalId,
      resourceType,
      physicalId,
      properties['TimeToLiveSpecification'],
      previousProperties['TimeToLiveSpecification']
    );
    // cfn-verdict: ddb-table-ttl-enable-without-name-update (dated in scripts/cfn-verdicts.ts, #8006)
    const ttlRefusal = ttlEnableWithoutNameRefusal(
      properties['TimeToLiveSpecification'],
      `AWS::DynamoDB::Table ${logicalId} TimeToLiveSpecification`
    );
    if (ttlRefusal !== undefined) {
      if (context?.replayingState !== true && context?.desiredFromAwsReadback !== true) {
        throw new ProvisioningError(
          `${maskSecrets(ttlRefusal)}. Nothing was applied to the table; fix the template value`,
          resourceType,
          logicalId,
          physicalId
        );
      }
      this.logger.warn(maskSecrets(`${ttlRefusal}. TimeToLive was left as it is.`));
    }
  }
  if (
    JSON.stringify(properties['GlobalSecondaryIndexes']) !==
    JSON.stringify(previousProperties['GlobalSecondaryIndexes'])
  ) {
    const gsiRefusal = gsiUnsendableChangeRefusal(
      previousProperties['GlobalSecondaryIndexes'],
      properties['GlobalSecondaryIndexes'],
      logicalId
    );
    if (gsiRefusal !== undefined) {
      throw new ProvisioningError(
        `${maskSecrets(gsiRefusal)} Nothing was applied to the table.`,
        resourceType,
        logicalId,
        physicalId
      );
    }
  }

  return { deletionProtectionChanged, sseChanged, sseRefusal };
}

export function refuseIndexCeilingsUnderProvisioned(
  this: DynamoDBTableProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context: UpdateContext | undefined,
  maskSecrets: SecretMasker,
  warn: (message: string) => void,
  billingOrThroughputChanged: boolean,
  effectiveBillingMode: 'PROVISIONED' | 'PAY_PER_REQUEST'
): void {
  if (effectiveBillingMode === 'PROVISIONED') {
    // Must match the send gate's truthiness test exactly.
    const ceilingIndexNames = (
      Array.isArray(properties['GlobalSecondaryIndexes'])
        ? (properties['GlobalSecondaryIndexes'] as unknown[])
        : []
    )
      .filter(
        (entry): entry is Record<string, unknown> =>
          entry !== null && typeof entry === 'object' && !Array.isArray(entry)
      )
      .filter((entry) => Boolean(entry['OnDemandThroughput']))
      .map((entry) =>
        typeof entry['IndexName'] === 'string' ? maskSecrets(entry['IndexName']) : '<unnamed>'
      );
    if (ceilingIndexNames.length > 0) {
      const modeNote = billingOrThroughputChanged
        ? ''
        : ' (the table is already PROVISIONED in AWS and this update sends no BillingMode change)';
      const message =
        `AWS::DynamoDB::Table ${logicalId}: GlobalSecondaryIndexes ` +
        `${ceilingIndexNames.join(', ')} declare OnDemandThroughput while the table's ` +
        `billing mode is PROVISIONED${modeNote}, which AWS accepts only on a ` +
        `PAY_PER_REQUEST table. Remove the per-index OnDemandThroughput, or set ` +
        `BillingMode: PAY_PER_REQUEST.`;
      if (context?.replayingState === true || context?.desiredFromAwsReadback === true) {
        warn(
          `${message} Downgraded to a warning because this update's desired properties ` +
            `did not come from the template, so there is no template-side remedy; the ` +
            `per-index ceiling will be sent and AWS will reject it.`
        );
      } else {
        throw new ProvisioningError(
          `${message} No BillingMode flip and no index change were applied.`,
          resourceType,
          logicalId,
          physicalId
        );
      }
    }
  }
}

function sameKmsKeySpelling(a: string, b: string | undefined): boolean {
  if (b === undefined) return false;
  if (a === b) return true;
  const isArn = (spelling: string): boolean => spelling.includes(':key/');
  if (isArn(a) === isArn(b)) return false;
  const [arn, id] = isArn(a) ? [a, b] : [b, a];
  return !id.startsWith('alias/') && arn.slice(arn.lastIndexOf(':key/') + 5) === id;
}
