import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { DynamoEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';

/**
 * A `TableV2` (`AWS::DynamoDB::GlobalTable`) whose stream view type changes
 * under a Lambda consumer (issue #7000).
 *
 * DynamoDB refuses a new view type on an enabled stream, so cdkd must disable
 * the stream and enable the new one, as CloudFormation does. The change mints
 * a new stream arn, and the consumer's event source mapping must move onto it
 * in the same deploy (issue #6999).
 *
 * go-to-k/cdkd#7132: the replica also streams to a Kinesis data stream, with
 * `ApproximateCreationDateTimePrecision` MILLISECOND. An
 * `UpdateKinesisStreamingDestination` leaves the destination UPDATING for
 * minutes, which the update now waits out (and a later update first waits for
 * a destination still UPDATING).
 *
 * `CDKD_TEST_UPDATE` (comma-separated, cumulative):
 *   (unset)     NEW_IMAGE, Kinesis precision MILLISECOND
 *   `viewtype`  NEW_AND_OLD_IMAGES — a new stream arn
 *   `micro`     Kinesis precision MICROSECOND
 *   `back`      Kinesis precision MILLISECOND again
 *
 * go-to-k/cdkd#7538: a second, PROVISIONED table (`RemovalTable7538`, read
 * fixed 2, write auto-scaled) with a NEW_IMAGE stream, and no consumer:
 *   `refuse-write`  its WriteProvisionedThroughputSettings removed: refused
 *                   before any call, as CloudFormation refuses it
 *   `removals`      its BillingMode and its stream removed: the table stays
 *                   PROVISIONED and the stream is disabled, as CloudFormation
 *                   does
 *   `flip-fail`     (with `removals`) BillingMode PAY_PER_REQUEST beside a
 *                   queue SQS refuses: the rollback restores PROVISIONED from
 *                   the record's observed snapshot
 */
export class GlobalTableStreamViewTypeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const modes = new Set((process.env.CDKD_TEST_UPDATE ?? '').split(','));
    const kinesisStream = new kinesis.Stream(this, 'KinesisDestination7132', {
      streamName: 'cdkd-gt-stream-view-type-7132',
      streamMode: kinesis.StreamMode.ON_DEMAND,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const table = new dynamodb.TableV2(this, 'Table', {
      tableName: 'CdkdGlobalTableStreamViewType',
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      dynamoStream: modes.has('viewtype')
        ? dynamodb.StreamViewType.NEW_AND_OLD_IMAGES
        : dynamodb.StreamViewType.NEW_IMAGE,
      kinesisStream,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    // TableV2 does not expose the precision; the one replica is the stack's.
    (table.node.defaultChild as dynamodb.CfnGlobalTable).addPropertyOverride(
      'Replicas.0.KinesisStreamSpecification.ApproximateCreationDateTimePrecision',
      modes.has('micro') && !modes.has('back') ? 'MICROSECOND' : 'MILLISECOND'
    );

    const removals = modes.has('removals');
    const removalTable = new dynamodb.TableV2(this, 'RemovalTable7538', {
      tableName: 'CdkdGlobalTableRemoval7538',
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.provisioned({
        readCapacity: dynamodb.Capacity.fixed(2),
        writeCapacity: dynamodb.Capacity.autoscaled({ maxCapacity: 5 }),
      }),
      ...(!removals && { dynamoStream: dynamodb.StreamViewType.NEW_IMAGE }),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const removalCfn = removalTable.node.defaultChild as dynamodb.CfnGlobalTable;
    if (removals) removalCfn.addPropertyDeletionOverride('BillingMode');
    if (modes.has('refuse-write')) {
      removalCfn.addPropertyDeletionOverride('WriteProvisionedThroughputSettings');
    }
    if (removals && modes.has('flip-fail')) {
      removalCfn.addPropertyOverride('BillingMode', 'PAY_PER_REQUEST');
      removalCfn.addPropertyDeletionOverride('WriteProvisionedThroughputSettings');
      removalCfn.addPropertyDeletionOverride('Replicas.0.ReadProvisionedThroughputSettings');
      // Below SQS's 60 s minimum: refused after the table's update completed.
      const doomed = new sqs.CfnQueue(this, 'DoomedQueue7538', { messageRetentionPeriod: 10 });
      doomed.addDependency(removalCfn);
    }

    // go-to-k/cdkd#8485 (Phase 2g): a provisioned table whose write auto-scaling
    // declares SeedCapacity (write-only), then a replica-tag-only update
    // (CDKD_TEST_SEED_TAG a -> b; a global table's tags live in its replicas).
    // Re-sending the unchanged WriteProvisionedThroughputSettings re-applied the
    // declared scaling target over an out-of-band change. MultiRegionConsistency
    // (multi-Region strong consistency, three replicas) is SDK-unwired, so the
    // table takes the Cloud Control route the way a user's MRSC table does.
    const seedTag = process.env.CDKD_TEST_SEED_TAG;
    if (seedTag !== undefined) {
      const seed = {
        minCapacity: 1,
        maxCapacity: 2,
        seedCapacity: 1,
        targetTrackingScalingPolicyConfiguration: { targetValue: 70 },
      };
      // An MRSC set: the stack's region plus two others of us-east-1 / us-east-2 / us-west-2.
      const home = process.env.CDK_DEFAULT_REGION ?? 'us-east-1';
      const regions = [home, ...['us-east-1', 'us-east-2', 'us-west-2'].filter((r) => r !== home)].slice(0, 3);
      new dynamodb.CfnGlobalTable(this, 'SeedTable8485', {
        tableName: 'CdkdGlobalTableSeed8485',
        attributeDefinitions: [{ attributeName: 'pk', attributeType: 'S' }],
        keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
        billingMode: 'PROVISIONED',
        multiRegionConsistency: 'STRONG',
        writeProvisionedThroughputSettings: { writeCapacityAutoScalingSettings: seed },
        replicas: regions.map((region, i) => ({
          region,
          readProvisionedThroughputSettings: { readCapacityAutoScalingSettings: seed },
          ...(i === 0 ? { tags: [{ key: 'cdkd-8485', value: seedTag }] } : {}),
        })),
      }).applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    }

    const consumer = new lambda.Function(this, 'Consumer', {
      functionName: 'cdkd-gt-stream-view-type-consumer',
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
    });
    consumer.addEventSource(
      new DynamoEventSource(table, { startingPosition: lambda.StartingPosition.LATEST, batchSize: 1 })
    );
  }
}
