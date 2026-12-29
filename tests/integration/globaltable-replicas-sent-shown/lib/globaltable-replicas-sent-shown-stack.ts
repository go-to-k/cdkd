import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import type { Construct } from 'constructs';

/**
 * An on-demand TableV2 with one GSI and a Kinesis destination, no deletionProtection: CDK writes a
 * bare `{ IndexName }` entry under the replica, which the read never reports, and the read fills
 * in members the template leaves out. The replica also declares tags of its stream and a settings
 * replication mode. `CDKD_TEST_UPDATE=tags` changes the replica's tag.
 */
export class GlobalTableReplicasSentShownStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const modes = new Set((process.env.CDKD_TEST_UPDATE ?? '').split(',').filter(Boolean));
    const stream = new kinesis.Stream(this, 'Stream', {
      streamName: `${this.stackName}-stream`,
      streamMode: kinesis.StreamMode.ON_DEMAND,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const table = new dynamodb.TableV2(this, 'Table', {
      kinesisStream: stream,
      dynamoStream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
      tableName: `${this.stackName}-table`,
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      globalSecondaryIndexes: [
        { indexName: 'byG', partitionKey: { name: 'g', type: dynamodb.AttributeType.STRING } },
      ],
      tags: [{ key: 'purpose', value: modes.has('tags') ? 'two' : 'one' }],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const cfnTable = table.node.defaultChild as cdk.CfnResource;
    cfnTable.overrideLogicalId('Table');
    cfnTable.addPropertyOverride('Replicas.0.ReplicaStreamSpecification.Tags', [
      { Key: 'team', Value: 'core' },
    ]);
    cfnTable.addPropertyOverride('Replicas.0.GlobalTableSettingsReplicationMode', 'ENABLED');
  }
}
